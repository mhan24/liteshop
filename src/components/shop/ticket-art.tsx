import type { CSSProperties } from "react";

/** 印刷票面是装饰。计价和交付信息在下方正文中也有说明。 */
export function TicketArt() {
  return (
    <div className="ticket-art" aria-hidden="true">
      <div className="ticket-stack">
        <div className="ticket-sheet sheet-back">
          <i />
          <span>USD</span>
        </div>
        <div className="ticket-sheet sheet-middle">
          <i />
          <span>USDT / USDC</span>
        </div>
        <div className="ticket-sheet sheet-face">
          <div className="ticket-body">
            <span className="ticket-mast">DIGITAL GOODS</span>
            <div className="ticket-rosette">
              {Array.from({ length: 36 }, (_, i) => (
                <i key={i} style={{ "--turn": `${i * 5}deg` } as CSSProperties} />
              ))}
            </div>
            <strong>
              Digital
              <br />
              Pass
            </strong>
            <span className="ticket-sign">自动发卡 · 人工交付</span>
          </div>
          <div className="ticket-stub">
            <span>USD</span>
            <i />
            <b>PASS</b>
          </div>
        </div>
      </div>
    </div>
  );
}
