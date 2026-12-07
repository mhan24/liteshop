// Package worker 用 River 执行后台任务：交付邮件、Telegram 告警、网关撤单，
// 以及超时订单清扫与过期数据清理两个周期任务。
//
// 这里只做「任务结果 → 重试策略」的映射，业务逻辑都在 internal/service。
package worker

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/riverqueue/river/riverdriver/riverpgxv5"

	"liteshop/internal/jobs"
	"liteshop/internal/notify"
	"liteshop/internal/service"
)

const (
	// 通道未配置时的重试间隔：等运营把 SMTP 配好，不消耗重试次数。
	misconfiguredSnooze = 10 * time.Minute
	// 交付邮件最多等待这么久；之后放弃（买家仍可在订单页查看内容）。
	deliveryEmailMaxAge = 72 * time.Hour
	maxSnooze           = 15 * time.Minute

	sweepInterval = time.Minute
	purgeInterval = time.Hour
)

// Options 调整 Runner 的行为；零值即生产默认。
type Options struct {
	// SweepInterval 是超时订单清扫的间隔（默认 1 分钟）。
	SweepInterval time.Duration
	// StopTimeout 是优雅停机时等待在途任务的上限（默认 20 秒），超时后取消任务上下文。
	StopTimeout time.Duration
	// FetchPollInterval 覆盖 River 的轮询间隔（测试用）。
	FetchPollInterval time.Duration
	// SnoozeMisconfigured 覆盖通道未配置时的重试间隔（测试用）。
	SnoozeMisconfigured time.Duration
}

// Runner 持有消费任务的 River 客户端。
type Runner struct {
	client      *river.Client[pgx.Tx]
	logger      *slog.Logger
	stopTimeout time.Duration
}

// New 创建 Runner。svc 入队用的客户端与这里消费用的客户端相互独立，共用同一个连接池。
func New(pool *pgxpool.Pool, svc *service.Service, logger *slog.Logger, opts Options) (*Runner, error) {
	if logger == nil {
		logger = slog.Default()
	}
	if opts.SweepInterval <= 0 {
		opts.SweepInterval = sweepInterval
	}
	if opts.StopTimeout <= 0 {
		opts.StopTimeout = 20 * time.Second
	}
	if opts.SnoozeMisconfigured <= 0 {
		opts.SnoozeMisconfigured = misconfiguredSnooze
	}

	workers := river.NewWorkers()
	river.AddWorker(workers, &deliveryEmailWorker{svc: svc, snooze: opts.SnoozeMisconfigured})
	river.AddWorker(workers, &telegramAlertWorker{svc: svc})
	river.AddWorker(workers, &cancelPaymentWorker{svc: svc})
	river.AddWorker(workers, &sweepWorker{svc: svc, logger: logger})
	river.AddWorker(workers, &purgeWorker{svc: svc, logger: logger})

	client, err := river.NewClient(riverpgxv5.New(pool), &river.Config{
		Queues: map[string]river.QueueConfig{
			jobs.QueueEmail:   {MaxWorkers: 4},
			jobs.QueuePayment: {MaxWorkers: 4},
			jobs.QueueNotify:  {MaxWorkers: 2},
			jobs.QueueSystem:  {MaxWorkers: 1},
		},
		Workers:           workers,
		Logger:            logger,
		JobTimeout:        2 * time.Minute,
		FetchPollInterval: opts.FetchPollInterval,
		PeriodicJobs: []*river.PeriodicJob{
			river.NewPeriodicJob(river.PeriodicInterval(opts.SweepInterval),
				func() (river.JobArgs, *river.InsertOpts) { return jobs.SweepExpiredOrders{}, nil },
				&river.PeriodicJobOpts{RunOnStart: true}),
			river.NewPeriodicJob(river.PeriodicInterval(purgeInterval),
				func() (river.JobArgs, *river.InsertOpts) { return jobs.PurgeExpiredRecords{}, nil },
				&river.PeriodicJobOpts{RunOnStart: true}),
		},
	})
	if err != nil {
		return nil, fmt.Errorf("创建任务队列客户端: %w", err)
	}
	return &Runner{client: client, logger: logger, stopTimeout: opts.StopTimeout}, nil
}

// Start 开始消费任务，立即返回。
func (r *Runner) Start(ctx context.Context) error {
	// 不把调用方的 ctx 交给 River：停机信号到来时要走 Stop 的优雅流程，而不是直接取消在途任务。
	return r.client.Start(context.WithoutCancel(ctx))
}

// Stop 优雅停机：不再领取新任务，等待在途任务完成；超过 StopTimeout 后取消它们的上下文。
// 被取消的任务会按重试策略稍后重新执行，不会丢失。
func (r *Runner) Stop() error {
	ctx, cancel := context.WithTimeout(context.Background(), r.stopTimeout)
	defer cancel()
	err := r.client.Stop(ctx)
	if err == nil {
		return nil
	}
	r.logger.Warn("在途任务未在期限内完成，取消后退出", "error", err)
	hardCtx, hardCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer hardCancel()
	return r.client.StopAndCancel(hardCtx)
}

// ---- 交付邮件 ----

type deliveryEmailWorker struct {
	river.WorkerDefaults[jobs.DeliveryEmail]
	svc    *service.Service
	snooze time.Duration
}

func (w *deliveryEmailWorker) Timeout(*river.Job[jobs.DeliveryEmail]) time.Duration {
	return time.Minute
}

func (w *deliveryEmailWorker) Work(ctx context.Context, job *river.Job[jobs.DeliveryEmail]) error {
	err := w.svc.SendDeliveryEmail(ctx, job.Args.DeliveryID)
	if err == nil {
		return nil
	}
	failure := notify.AsFailure(err)
	if failure == nil {
		return err
	}
	switch failure.Kind {
	case notify.Permanent:
		// 这封信本身投不出去（如收件地址被拒），重试无意义。
		return river.JobCancel(err)
	case notify.Misconfigured:
		if time.Since(job.CreatedAt) > deliveryEmailMaxAge {
			return river.JobCancel(fmt.Errorf("邮件通道长期不可用，放弃发送: %w", err))
		}
		return river.JobSnooze(w.snooze)
	default:
		// 对端暂时不可用（含 421/4xx）：只影响这一个任务，按退避重试，不阻塞队列里的其它邮件。
		if failure.RetryAfter > 0 {
			return river.JobSnooze(min(failure.RetryAfter, maxSnooze))
		}
		return err
	}
}

// ---- Telegram 告警 ----

type telegramAlertWorker struct {
	river.WorkerDefaults[jobs.TelegramAlert]
	svc *service.Service
}

func (w *telegramAlertWorker) Timeout(*river.Job[jobs.TelegramAlert]) time.Duration {
	return 30 * time.Second
}

func (w *telegramAlertWorker) Work(ctx context.Context, job *river.Job[jobs.TelegramAlert]) error {
	err := w.svc.DeliverTelegramAlert(ctx, job.Args)
	if err == nil {
		return nil
	}
	failure := notify.AsFailure(err)
	if failure == nil {
		return err
	}
	switch {
	case failure.Kind != notify.Transient:
		// 告警是尽力而为的提醒：配置有误或消息被拒时直接放弃，后台工作台仍能看到待办。
		return river.JobCancel(err)
	case failure.RetryAfter > 0:
		return river.JobSnooze(min(failure.RetryAfter, maxSnooze))
	default:
		return err
	}
}

// ---- 网关撤单 ----

type cancelPaymentWorker struct {
	river.WorkerDefaults[jobs.CancelGatewayPayment]
	svc *service.Service
}

func (w *cancelPaymentWorker) Timeout(*river.Job[jobs.CancelGatewayPayment]) time.Duration {
	return time.Minute
}

func (w *cancelPaymentWorker) Work(ctx context.Context, job *river.Job[jobs.CancelGatewayPayment]) error {
	return w.svc.ProcessGatewayCancel(ctx, job.Args.OrderNo, job.Attempt >= job.MaxAttempts)
}

// ---- 周期任务 ----

type sweepWorker struct {
	river.WorkerDefaults[jobs.SweepExpiredOrders]
	svc    *service.Service
	logger *slog.Logger
}

func (w *sweepWorker) Work(ctx context.Context, _ *river.Job[jobs.SweepExpiredOrders]) error {
	result, err := w.svc.SweepExpiredOrders(ctx)
	if result.Expired > 0 || result.Stalled > 0 {
		w.logger.Info("已清扫超时订单", "expired", result.Expired, "stalled", result.Stalled)
	}
	if errors.Is(err, context.Canceled) {
		return nil // 停机打断；下一轮继续
	}
	return err
}

type purgeWorker struct {
	river.WorkerDefaults[jobs.PurgeExpiredRecords]
	svc    *service.Service
	logger *slog.Logger
}

func (w *purgeWorker) Work(ctx context.Context, _ *river.Job[jobs.PurgeExpiredRecords]) error {
	deleted, err := w.svc.PurgeExpired(ctx)
	if deleted > 0 {
		w.logger.Info("已清理过期数据", "rows", deleted)
	}
	return err
}
