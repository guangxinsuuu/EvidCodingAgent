/** 对外固定错误码。HTTP 正文、Git 内容、凭据和底层网络错误留在相应私有访问边界。 */
export class GitHubAppError extends Error {
  constructor(readonly code: string, readonly statusCode = 500) { super(code); }
}
