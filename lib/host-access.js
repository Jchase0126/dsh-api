/**
 * All panel routes require a DSH-authenticated caller. DSH 0.3 enforces
 * route.auth centrally. On 0.2, exact routes bypass the shared /api handler,
 * so also ask the host's connection service before reading any request body.
 * Never interpret a loopback address or Origin as a login.
 */
export function requireHostAccess(route, getConnection) {
  return {
    ...route,
    auth: "required",
    async handler(req, res, authenticatedPeer) {
      // 0.3 supplies an already admitted Peer as a third argument. A second
      // admission would use a raw Node request instead of the host's facts.
      if (authenticatedPeer?.signal?.aborted === false) return route.handler(req, res);
      let denial = 503;
      try {
        const connection = getConnection();
        if (typeof connection?.admit === "function") {
          const admission = await connection.admit(req);
          if (admission?.peer && !("rejection" in admission)) denial = 0;
          else if (admission?.rejection === 401 || admission?.rejection === 403) denial = admission.rejection;
        } else if (typeof connection?.requestRejection === "function") {
          const result = await connection.requestRejection(req);
          if (result === undefined) denial = 0;
          else if (result === 401 || result === 403) denial = result;
        }
      } catch {
        // The authentication service may be restarting. Fail closed.
      }
      if (denial === 0) return route.handler(req, res);
      res.statusCode = denial;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({
        ok: false,
        code: "dsh_access_required",
        error: denial === 503 ? "DSH 登录验证服务暂不可用，请检查宿主版本或稍后重试" : "请从已登录的 DSH 页面打开插件",
      }));
    },
  };
}
