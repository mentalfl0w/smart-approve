/** Only a short opening directive can lower the session log ceiling. */
export function logLimit(text: string): number | "delegate-logs" | undefined {
  const directive = text.trim().split(/[.!。！；;，]/u, 1)[0].trim().toLowerCase().replace(/\s+/gu, " ");
  if (/^(?:please )?(?:delegate log (?:reading|reads) only|only delegate log (?:reading|reads))$/.test(directive) ||
      /^(?:请)?只(?:允许|让)子代理(?:看|查|读取|查看)日志$/.test(directive)) return "delegate-logs";
  if (/^(?:please )?(?:no more log(?: reads|s)|(?:(?:do not|don't) read|stop reading) (?:any more |the )?logs)$/.test(directive) ||
      /^(?:请)?(?:不要|禁止|停止|不再|别)(?:再)?(?:看|查|读|读取|查看)日志(?:了)?$/.test(directive)) return 0;
  const cap = /^(?:please )?(?:limit log reads to (\d{1,6}) lines?|read (?:at most|up to) (\d{1,6}) log lines?)$/.exec(directive)
    ?? /^(?:请)?(?:日志最多(?:看|读|读取|查看)? ?(\d{1,6}) ?行|最多(?:看|读|读取|查看) ?(\d{1,6}) ?行日志)$/.exec(directive);
  if (cap) return Number(cap[1] ?? cap[2]);
}
