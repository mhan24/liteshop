package domain

import "testing"

func TestParseCents(t *testing.T) {
	valid := map[string]Cents{"0": 0, "12": 1200, "12.3": 1230, "12.34": 1234, "0.01": 1, "12.340000": 1234, "999999.99": 99999999, "007.5": 750}
	for text, want := range valid {
		got, err := ParseCents(text)
		if err != nil || got != want {
			t.Errorf("ParseCents(%q) = %d, %v；期望 %d", text, got, err, want)
		}
	}
	for _, text := range []string{"", " 1", "1 ", "-1", "+1", "1.", ".5", "1.234", "1.000001", "1e2", "1,000", "abc", "1.2.3", "12.3456789", "9999999999999"} {
		if _, err := ParseCents(text); err == nil {
			t.Errorf("ParseCents(%q) 应当失败", text)
		}
	}
}

func TestCentsFormatting(t *testing.T) {
	cases := []struct {
		c               Cents
		fixed, shortest string
	}{{0, "0.00", "0"}, {1, "0.01", "0.01"}, {10, "0.10", "0.1"}, {1200, "12.00", "12"}, {1230, "12.30", "12.3"}, {1234, "12.34", "12.34"}, {-250, "-2.50", "-2.5"}, {100000, "1000.00", "1000"}}
	for _, c := range cases {
		if c.c.String() != c.fixed || c.c.Decimal() != c.shortest {
			t.Errorf("%d: String=%s Decimal=%s", c.c, c.c.String(), c.c.Decimal())
		}
		if c.c >= 0 {
			if back, err := ParseCents(c.c.Decimal()); err != nil || back != c.c {
				t.Errorf("%d 经 Decimal 往返后为 %d (%v)", c.c, back, err)
			}
		}
	}
}

func TestSettleable(t *testing.T) {
	if Cents(0).Settleable() || Cents(100_000_000).Settleable() || !Cents(1).Settleable() || !MaxAmount.Settleable() {
		t.Error("可结算范围判断有误")
	}
}
