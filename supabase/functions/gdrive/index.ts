// 시황 일지 ↔ 구글 드라이브 연동 (사진·첨부파일 저장)
// - 처음 한 번 구글 계정을 연결하면 갱신 토큰을 gdrive_tokens 테이블에 보관하고,
//   이후 앱은 이 함수를 거쳐 사용자의 드라이브 '시황 일지' 폴더에 파일을 올리고 읽는다.
// - 권한 범위는 drive.file: 이 앱이 만든 파일만 접근할 수 있다(드라이브의 다른 파일은 볼 수 없음).
// - 필요한 비밀값(Supabase Edge Function Secrets): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
// - 구글 리디렉션 URI: <SUPABASE_URL>/functions/v1/gdrive
// verify_jwt=false 로 배포(구글 콜백은 JWT가 없음). 나머지 요청은 함수 안에서 로그인 사용자를 확인한다.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const keyFrom = (single: string, multi: string) => {
  const v = Deno.env.get(single);
  if (v) return v;
  try { return JSON.parse(Deno.env.get(multi) || "{}").default || ""; } catch { return ""; }
};
const SRK = keyFrom("SUPABASE_SERVICE_ROLE_KEY", "SUPABASE_SECRET_KEYS");
const ANON = keyFrom("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEYS");
const CID = (Deno.env.get("GOOGLE_CLIENT_ID") || "").trim();      // 붙여넣을 때 딸려 온 공백·줄바꿈 제거
const CSEC = (Deno.env.get("GOOGLE_CLIENT_SECRET") || "").trim();
const FN_URL = `${SB_URL}/functions/v1/gdrive`;
const FOLDER_NAME = "시황 일지";
const MAX_BYTES = 20 * 1024 * 1024;
const ALLOWED_RETURN = [/^https:\/\/daniyalwon-pixel\.github\.io\/TradingBond\//i, /^http:\/\/localhost(:\d+)?\//i];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-action, x-name",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Expose-Headers": "content-type, content-length",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, msg: string, public code = "") { super(msg); } }

// ---------- Supabase(service role) ----------
const sbHeaders = () => {
  const h: Record<string, string> = { apikey: SRK, "Content-Type": "application/json" };
  if (!SRK.startsWith("sb_")) h.Authorization = `Bearer ${SRK}`;
  return h;
};
async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbHeaders(), ...(init.headers || {}) } });
  if (!r.ok) throw new HttpError(500, `DB 오류 (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}
type Row = { user_id: string; refresh_token: string; access_token?: string | null; expires_at?: string | null; folder_id?: string | null; email?: string | null };
const getRow = async (uid: string): Promise<Row | null> => (await rest(`gdrive_tokens?user_id=eq.${uid}&select=*`))?.[0] ?? null;
const saveRow = (row: Partial<Row> & { user_id: string }) =>
  rest("gdrive_tokens?on_conflict=user_id", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ ...row, updated_at: new Date().toISOString() }),
  });

async function userId(req: Request): Promise<string> {
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer\s+\S+/i.test(auth)) throw new HttpError(401, "로그인이 필요합니다.");
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: ANON, Authorization: auth } });
  if (!r.ok) throw new HttpError(401, "로그인이 필요합니다.");
  const u = await r.json();
  if (!u?.id) throw new HttpError(401, "로그인이 필요합니다.");
  return u.id;
}

// ---------- Google ----------
async function tokenRequest(params: Record<string, string>) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CID, client_secret: CSEC, ...params }),
  });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, j };
}
async function accessToken(uid: string): Promise<{ token: string; row: Row }> {
  const row = await getRow(uid);
  if (!row) throw new HttpError(409, "구글 드라이브가 연결되어 있지 않습니다.", "not_connected");
  if (row.access_token && row.expires_at && new Date(row.expires_at).getTime() > Date.now() + 60_000) return { token: row.access_token, row };
  const { ok, j } = await tokenRequest({ grant_type: "refresh_token", refresh_token: row.refresh_token });
  if (!ok) {
    if (j.error === "invalid_grant") throw new HttpError(409, "구글 드라이브 연결이 만료되었습니다. 설정에서 다시 연결해 주세요.", "reconnect");
    throw new HttpError(502, `구글 인증 오류: ${j.error_description || j.error || "알 수 없음"}`);
  }
  row.access_token = j.access_token;
  row.expires_at = new Date(Date.now() + (j.expires_in || 3600) * 1000).toISOString();
  await saveRow({ user_id: uid, refresh_token: row.refresh_token, access_token: row.access_token, expires_at: row.expires_at });
  return { token: j.access_token, row };
}
const gfetch = (token: string, url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });

async function folderId(uid: string, token: string, row: Row): Promise<string> {
  if (row.folder_id) {
    const r = await gfetch(token, `https://www.googleapis.com/drive/v3/files/${row.folder_id}?fields=id,trashed`);
    if (r.ok) { const f = await r.json(); if (!f.trashed) return row.folder_id; } else await r.body?.cancel();
  }
  const r = await gfetch(token, "https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
  });
  if (!r.ok) throw new HttpError(502, `드라이브 폴더를 만들지 못했습니다 (${r.status}).`);
  const id = (await r.json()).id as string;
  await saveRow({ user_id: uid, refresh_token: row.refresh_token, folder_id: id });
  row.folder_id = id;
  return id;
}

// ---------- 동작 ----------
async function upload(uid: string, req: Request) {
  const name = decodeURIComponent(req.headers.get("x-name") || "file").slice(0, 200) || "file";
  const mime = (req.headers.get("content-type") || "application/octet-stream").split(";")[0];
  const len = +(req.headers.get("content-length") || 0);
  if (len > MAX_BYTES) throw new HttpError(413, "파일이 20MB를 넘습니다.");
  const data = new Uint8Array(await req.arrayBuffer());
  if (!data.length) throw new HttpError(400, "빈 파일입니다.");
  if (data.length > MAX_BYTES) throw new HttpError(413, "파일이 20MB를 넘습니다.");
  const { token, row } = await accessToken(uid);
  const parent = await folderId(uid, token, row);
  const b = "mj" + crypto.randomUUID().replace(/-/g, "");
  const enc = new TextEncoder();
  const pre = enc.encode(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parent], mimeType: mime })}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`);
  const post = enc.encode(`\r\n--${b}--`);
  const body = new Uint8Array(pre.length + data.length + post.length);
  body.set(pre, 0); body.set(data, pre.length); body.set(post, pre.length + data.length);
  const r = await gfetch(token, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,mimeType", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${b}` },
    body,
  });
  if (!r.ok) throw new HttpError(502, `드라이브 업로드 실패 (${r.status}): ${(await r.text()).slice(0, 200)}`);
  const f = await r.json();
  return json({ id: f.id, name: f.name, size: +(f.size || data.length), mime: f.mimeType || mime });
}

// 큰 첨부: 구글 '이어 올리기(resumable)' 주소를 만들어 돌려줌 → 브라우저가 파일을 구글에 직접 PUT (이 함수를 거치지 않음)
// 주소 자체가 1회용 업로드 권한이라 토큰은 노출되지 않음. Origin 을 넣어야 브라우저에서 CORS 로 응답을 읽을 수 있음
const ALLOWED_ORIGINS = [/^https:\/\/daniyalwon-pixel\.github\.io$/i, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i];
async function uploadSession(uid: string, b: { name?: string; mime?: string; size?: number; origin?: string }) {
  const name = String(b.name || "file").slice(0, 200) || "file";
  const mime = String(b.mime || "application/octet-stream").split(";")[0];
  const size = Math.floor(+(b.size || 0));
  const origin = String(b.origin || "");
  if (!(size > 0)) throw new HttpError(400, "빈 파일입니다.");
  if (size > MAX_BYTES) throw new HttpError(413, "파일이 20MB를 넘습니다.");
  if (!ALLOWED_ORIGINS.some((re) => re.test(origin))) throw new HttpError(400, "허용되지 않은 주소입니다.");
  const { token, row } = await accessToken(uid);
  const parent = await folderId(uid, token, row);
  const r = await gfetch(token, "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": mime, "X-Upload-Content-Length": String(size), Origin: origin },
    body: JSON.stringify({ name, parents: [parent], mimeType: mime }),
  });
  const loc = r.headers.get("location");
  await r.body?.cancel();
  if (!r.ok || !loc) throw new HttpError(502, `드라이브 업로드 준비 실패 (${r.status})`);
  return json({ url: loc });
}

async function download(uid: string, id: string) {
  if (!/^[\w-]{10,}$/.test(id)) throw new HttpError(400, "잘못된 파일 id입니다.");
  const { token } = await accessToken(uid);
  const r = await gfetch(token, `https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  if (r.status === 404) throw new HttpError(404, "드라이브에서 파일을 찾지 못했습니다(삭제되었을 수 있음).", "gone");
  if (!r.ok) throw new HttpError(502, `드라이브에서 파일을 읽지 못했습니다 (${r.status}).`);
  return new Response(r.body, {
    headers: { ...CORS, "Content-Type": r.headers.get("content-type") || "application/octet-stream", "Cache-Control": "private, max-age=31536000, immutable" },
  });
}

async function trash(uid: string, ids: string[]) {
  const { token } = await accessToken(uid);
  const done: string[] = [];
  for (const id of ids.filter((x) => /^[\w-]{10,}$/.test(x)).slice(0, 100)) {
    const r = await gfetch(token, `https://www.googleapis.com/drive/v3/files/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }),
    });
    if (r.ok || r.status === 404) done.push(id);
    await r.body?.cancel();
  }
  return json({ trashed: done });
}

async function status(uid: string) {
  if (!CID || !CSEC) return json({ configured: false, connected: false });
  const row = await getRow(uid);
  return json({ configured: true, connected: !!row, email: row?.email || null });
}

async function authUrl(uid: string, returnTo: string) {
  if (!CID || !CSEC) throw new HttpError(503, "서버에 구글 연결 정보(GOOGLE_CLIENT_ID/SECRET)가 아직 설정되지 않았습니다.", "not_configured");
  if (!ALLOWED_RETURN.some((re) => re.test(returnTo))) throw new HttpError(400, "허용되지 않은 주소입니다.");
  const state = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
  await rest("gdrive_oauth_states", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ state, user_id: uid, return_to: returnTo }) });
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: CID, redirect_uri: FN_URL, response_type: "code",
    scope: "openid email https://www.googleapis.com/auth/drive.file",
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state,
  }).toString();
  return json({ url: u.toString() });
}

async function disconnect(uid: string) {
  const row = await getRow(uid);
  if (row) {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(row.refresh_token)}`, { method: "POST" }).then((r) => r.body?.cancel()).catch(() => {});
    await rest(`gdrive_tokens?user_id=eq.${uid}`, { method: "DELETE" });
  }
  return json({ ok: true });
}

// 구글이 돌려보내는 GET 콜백
async function callback(url: URL) {
  const state = url.searchParams.get("state") || "";
  const rows = state ? await rest(`gdrive_oauth_states?state=eq.${encodeURIComponent(state)}&select=*`) : [];
  const st = rows?.[0];
  if (st) await rest(`gdrive_oauth_states?state=eq.${encodeURIComponent(state)}`, { method: "DELETE" });
  await rest(`gdrive_oauth_states?created_at=lt.${new Date(Date.now() - 3600_000).toISOString()}`, { method: "DELETE" }).catch(() => {});
  const back = (q: string) => {
    if (!st) return new Response("연결 요청이 만료되었거나 잘못되었습니다. 앱에서 다시 시도해 주세요.", { status: 400, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    return new Response(null, { status: 302, headers: { Location: st.return_to.split("#")[0].replace(/[?&]gdrive=[^&]*/g, "") + (st.return_to.includes("?") ? "&" : "?") + q } });
  };
  if (!st || Date.now() - new Date(st.created_at).getTime() > 10 * 60_000) return back("gdrive=error&msg=" + encodeURIComponent("연결 요청이 만료되었습니다. 다시 시도해 주세요."));
  const err = url.searchParams.get("error");
  if (err) return back("gdrive=error&msg=" + encodeURIComponent(err === "access_denied" ? "구글 연결을 취소했습니다." : err));
  const { ok, j } = await tokenRequest({ grant_type: "authorization_code", code: url.searchParams.get("code") || "", redirect_uri: FN_URL });
  if (!ok || !j.refresh_token) return back("gdrive=error&msg=" + encodeURIComponent("구글 인증 실패: " + (j.error_description || j.error || "갱신 토큰 없음")));
  let email: string | null = null;
  try { email = JSON.parse(atob(String(j.id_token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email || null; } catch { /* ignore */ }
  const prev = await getRow(st.user_id);
  await saveRow({
    user_id: st.user_id, refresh_token: j.refresh_token, access_token: j.access_token,
    expires_at: new Date(Date.now() + (j.expires_in || 3600) * 1000).toISOString(), email, folder_id: prev?.folder_id ?? null,
  });
  return back("gdrive=connected");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    if (req.method === "GET" && (url.searchParams.has("state") || url.searchParams.has("code") || url.searchParams.has("error"))) return await callback(url);
    if (req.method !== "POST") return json({ error: "지원하지 않는 요청입니다." }, 405);
    const uid = await userId(req);
    const action = req.headers.get("x-action") || "";
    if (action === "upload") return await upload(uid, req);
    const body = await req.json().catch(() => ({}));
    switch (body.action || action) {
      case "status": return await status(uid);
      case "auth-url": return await authUrl(uid, String(body.return_to || ""));
      case "disconnect": return await disconnect(uid);
      case "get": return await download(uid, String(body.id || ""));
      case "upload-session": return await uploadSession(uid, body);
      case "trash": return await trash(uid, Array.isArray(body.ids) ? body.ids.map(String) : []);
      default: return json({ error: "알 수 없는 동작입니다." }, 400);
    }
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
    return json({ error: "서버 오류: " + (e instanceof Error ? e.message : String(e)) }, 500);
  }
});
