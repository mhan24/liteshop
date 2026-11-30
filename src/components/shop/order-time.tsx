const shopTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "numeric", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function OrderTime({ value }: { value: Date }) {
  return <time dateTime={value.toISOString()}>{`${shopTime.format(value)}（北京时间）`}</time>;
}
