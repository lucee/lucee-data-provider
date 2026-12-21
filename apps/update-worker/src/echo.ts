/**
 * Native implementation of /rest/update/provider/echo{Get,Post,Put,Delete},
 * used by Lucee core HTTP tests (test/tags/Http.cfc).
 */
export async function handleEcho(request: Request, url: URL): Promise<Response> {
	const statusParam = url.searchParams.get("statusCode") ?? "";
	const mimeType = url.searchParams.get("mimeType") ?? "";
	const charset = url.searchParams.get("charset") ?? "";

	let status = 200;
	if (statusParam) {
		const parsed = Number.parseInt(statusParam, 10);
		if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 599) {
			status = parsed;
		}
	}

	const headersObj: Record<string, string> = {};
	for (const [k, v] of request.headers.entries()) {
		headersObj[k] = v;
	}

	const urlParams: Record<string, string> = {};
	for (const [k, v] of url.searchParams.entries()) {
		urlParams[k] = v;
	}

	const formParams: Record<string, string> = {};
	let content = "";
	if (request.method !== "GET" && request.method !== "HEAD") {
		const ct = request.headers.get("content-type") ?? "";
		if (ct.includes("application/x-www-form-urlencoded")) {
			content = await request.text();
			const sp = new URLSearchParams(content);
			for (const [k, v] of sp.entries()) {
				formParams[k] = v;
			}
		} else {
			content = await request.text();
		}
	}

	const payload = {
		httpRequestData: {
			content,
			headers: headersObj,
			method: request.method,
			protocol: "HTTP/1.1",
		},
		form: formParams,
		url: urlParams,
		cgi: {
			request_method: request.method,
			server_protocol: "HTTP/1.1",
			path_info: url.pathname,
			http_user_agent: request.headers.get("user-agent") ?? "",
		},
		session: {},
	};

	const contentType = mimeType
		? charset
			? mimeType + ";charset=" + charset
			: mimeType
		: "application/json; charset=UTF-8";

	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"content-type": contentType,
			"cache-control": "no-store",
		},
	});
}
