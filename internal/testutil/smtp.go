package testutil

import (
	"bufio"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"
)

// SMTPMessage 是假 SMTP 服务器收到的一封邮件。
type SMTPMessage struct {
	From string
	To   string
	Data string
}

// SMTPServer 是只用于测试的最小 SMTP 服务器：不支持 TLS 与认证，
// 可以按收件人脚本化失败应答，并统计连接数以验证连接复用。
type SMTPServer struct {
	listener net.Listener

	mu          sync.Mutex
	messages    []SMTPMessage
	connections int
	// rcptReplies 为指定收件人预置的 RCPT 应答（用一次即移除），如 "421 4.7.0 try later"。
	rcptReplies map[string][]string
	// dataReplies 为指定收件人预置的 DATA 结束应答。
	dataReplies map[string][]string
}

// NewSMTPServer 启动服务器并在测试结束时关闭。
func NewSMTPServer(t testing.TB) *SMTPServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s := &SMTPServer{listener: ln, rcptReplies: map[string][]string{}, dataReplies: map[string][]string{}}
	go s.serve()
	t.Cleanup(func() { _ = ln.Close() })
	return s
}

// Host 与 Port 返回监听地址。
func (s *SMTPServer) Host() string { return "127.0.0.1" }
func (s *SMTPServer) Port() int    { return s.listener.Addr().(*net.TCPAddr).Port }

// FailRecipientOnce 让下一次发给 to 的 RCPT 命令收到 reply。
func (s *SMTPServer) FailRecipientOnce(to, reply string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rcptReplies[to] = append(s.rcptReplies[to], reply)
}

// FailDataOnce 让下一封发给 to 的邮件在 DATA 结束时收到 reply。
func (s *SMTPServer) FailDataOnce(to, reply string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dataReplies[to] = append(s.dataReplies[to], reply)
}

// Messages 返回已接收的邮件。
func (s *SMTPServer) Messages() []SMTPMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]SMTPMessage(nil), s.messages...)
}

// Connections 返回累计接受的连接数。
func (s *SMTPServer) Connections() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.connections
}

func (s *SMTPServer) serve() {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.connections++
		s.mu.Unlock()
		go s.handle(conn)
	}
}

func popReply(m map[string][]string, key string) string {
	queue := m[key]
	if len(queue) == 0 {
		return ""
	}
	m[key] = queue[1:]
	return queue[0]
}

func (s *SMTPServer) handle(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	say := func(format string, args ...any) { fmt.Fprintf(conn, format+"\r\n", args...) }
	say("220 test ESMTP")

	var from, to string
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		verb := strings.ToUpper(line)
		switch {
		case strings.HasPrefix(verb, "EHLO"), strings.HasPrefix(verb, "HELO"):
			say("250-test")
			say("250 8BITMIME")
		case strings.HasPrefix(verb, "MAIL FROM:"):
			from = address(line[len("MAIL FROM:"):])
			say("250 2.1.0 ok")
		case strings.HasPrefix(verb, "RCPT TO:"):
			to = address(line[len("RCPT TO:"):])
			s.mu.Lock()
			reply := popReply(s.rcptReplies, to)
			s.mu.Unlock()
			if reply != "" {
				say("%s", reply)
				if strings.HasPrefix(reply, "421") {
					return // 421 表示服务器即将关闭连接
				}
				continue
			}
			say("250 2.1.5 ok")
		case verb == "DATA":
			say("354 go ahead")
			var data strings.Builder
			for {
				l, err := r.ReadString('\n')
				if err != nil {
					return
				}
				if l == ".\r\n" {
					break
				}
				data.WriteString(l)
			}
			s.mu.Lock()
			reply := popReply(s.dataReplies, to)
			if reply == "" {
				s.messages = append(s.messages, SMTPMessage{From: from, To: to, Data: data.String()})
			}
			s.mu.Unlock()
			if reply != "" {
				say("%s", reply)
				if strings.HasPrefix(reply, "421") {
					return
				}
				continue
			}
			say("250 2.0.0 queued")
		case verb == "RSET":
			from, to = "", ""
			say("250 2.0.0 ok")
		case verb == "NOOP":
			say("250 2.0.0 ok")
		case verb == "QUIT":
			say("221 2.0.0 bye")
			return
		default:
			say("502 5.5.2 unsupported")
		}
	}
}

func address(arg string) string {
	arg = strings.TrimSpace(arg)
	if i := strings.IndexByte(arg, '>'); i >= 0 {
		arg = arg[:i]
	}
	return strings.TrimPrefix(arg, "<")
}
