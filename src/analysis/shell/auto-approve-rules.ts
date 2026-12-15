/**
 * Terminal command auto-approval rules.
 *
 * Ported from VS Code's default `chat.tools.terminal.autoApprove` table:
 *   src/vs/platform/terminal/common/autoApprove/defaultAutoApproveRules.ts
 *   src/vs/platform/terminal/common/autoApprove/gitAutoApproveRules.ts
 *   src/vs/platform/terminal/common/autoApprove/sortAutoApproveRules.ts
 *
 * Copyright (c) Microsoft Corporation. Licensed under the MIT License.
 * See THIRD_PARTY_NOTICES.md.
 *
 * Only negative matches affect review. A match adds a behavior, never
 * a verdict. Explicit human confirmation rules still take precedence.
 */

const REVIEW_RULES = [
  /^(?:rm|rmdir|del|erase|dd|kill|ps|top|taskkill|taskkill\.exe|curl|wget|chmod|chown|jq|xargs|eval)\b/,

  // Git output, external viewers and branch changes
  /^git(\s+(-C\s+\S+|--no-pager))*\s+log\b.*\s--output(=|\s|$)/,
  /^git(\s+(-C\s+\S+|--no-pager))*\s+show\b.*\s--output(=|\s|$)/,
  /^git(\s+(-C\s+\S+|--no-pager))*\s+diff\b.*\s--[^\w\s]*o[^\w\s]*u[^\w\s]*t[^\w\s]*p[^\w\s]*u[^\w\s]*t[^\w\s]*(=|\s|$)/,
  /^git(\s+(-C\s+\S+|--no-pager))*\s+grep\b.*\s(?:-[aIivwhHEGPFnlLqzco]*[^\w\s]*O\S*)(\s|$)/,
  /^git(\s+(-C\s+\S+|--no-pager))*\s+grep\b.*\s(?:--[^\w\s]*o[^\w\s]*p\S*)(\s|$)/,
  /^git(\s+(-C\s+\S+|--no-pager))*\s+branch\b.*\s-(d|D|m|M|-delete|-force)\b/,

  // Package installation with additional flags
  /^npm\s+ci\s+\S/,
  /^yarn\s+install\s+--frozen-lockfile\s+\S/,
  /^pnpm\s+install\s+--frozen-lockfile\s+\S/,

  // Other command options
  /^column\b.*\s-c\s+[0-9]{4,}/,
  /^date\b.*\s(-s|--set)\b/,
  /^find\b.*\s-(delete|exec|execdir|fprint|fprintf|fls|ok|okdir)\b/,
  /^rg\b.*\s(--pre|--hostname-bin)\b/,

  // sed programs
  /^sed\b.*\s(-[a-zA-Z]*(e|f)[a-zA-Z]*|--expression|--file)\b/,
  /^sed\b.*s\/.*\/.*\/[ew]/,
  /^sed\b(?:\s+(?:(?:-l|--line-length)\s+\S+|--line-length=\S+|-\S+))*\s+(['"])\s*(?:(?:\d+|\$|\/(?:\\.|[^\/])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^\/])*\/))?)?\s*!?\s*[erRwW](?:\s|\1)/,
  /^sed\b(?:\s+(?:(?:-l|--line-length)\s+\S+|--line-length=\S+|-\S+))*\s+(['"])(?:\\.|(?!\1).)*[;{]\s*(?:(?:\d+|\$|\/(?:\\.|[^\/])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^\/])*\/))?)?\s*!?\s*[erRwW](?:\s|\1|[;}])/,
  /^sed\b(?:\s+(?:(?:-l|--line-length)\s+\S+|--line-length=\S+|-\S+))*\s+(?:(?:\d+|\$|\/(?:\\.|[^\/])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^\/])*\/))?)?\s*!?\s*[erRwW](?:\s|$)/,

  // Sort and tree output
  /^sort\b.*\s-(o|S)\b/,
  /^sort\b.*\s(?:\$?['"]|\\)*-(?:\$?['"]|\\)*-(?:\$?['"]|\\)*c(?:\$?['"]|\\)*o/,
  /^sort\b.*\s(?:\$?['"]|\\)*-(?:\$?['"]|\\)*-(?:\$?['"]|\\)*o/s,
  /^tree\b.*\s-o\b/,
];

export function matchesReviewRule(segment: string): boolean {
  const command = segment.trim();
  return REVIEW_RULES.some(rule => rule.test(command));
}
