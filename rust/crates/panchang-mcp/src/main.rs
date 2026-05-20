use axum::{
    Router,
    extract::Json,
    http::{HeaderMap, StatusCode, header::AUTHORIZATION},
    response::{IntoResponse, Json as JsonResponse, Response},
    routing::{get, post},
};
use panchang_core::{
    CivilDayRequest, PanchangDayRequest, SnapshotRequest, civil_day, panchang_day, snapshot,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tower_http::{cors::CorsLayer, trace::TraceLayer};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[derive(Debug, Deserialize)]
struct JsonRpcRequest {
    /// Protocol version field; deserialized to accept the JSON-RPC envelope
    /// faithfully but not used at runtime (we always reply with "2.0").
    #[allow(dead_code)]
    jsonrpc: Option<String>,
    id: Option<Value>,
    method: String,
    params: Option<Value>,
}

#[derive(Debug, Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Debug, Serialize)]
struct JsonRpcError {
    code: i32,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
}

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer().json())
        .init();

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(|| async { "ready" }))
        .route("/mcp", post(mcp))
        .layer(TraceLayer::new_for_http())
        .layer(CorsLayer::permissive());

    let bind = std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".to_string());
    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .expect("bind MCP listener");
    tracing::info!(%bind, "panchang-mcp listening");
    axum::serve(listener, app).await.expect("serve MCP");
}

async fn mcp(headers: HeaderMap, Json(req): Json<JsonRpcRequest>) -> Response {
    let id = req.id.clone();
    if !is_authorized(&headers) {
        return (
            StatusCode::UNAUTHORIZED,
            JsonResponse(err(
                id,
                -32001,
                "MCP shared password is required".to_string(),
                Some(json!({
                    "hint": "Pass Authorization: Bearer <MCP_SHARED_SECRET> or x-mcp-password: <MCP_SHARED_SECRET>."
                })),
            )),
        )
            .into_response();
    }

    let id = req.id.clone();
    let out = match req.method.as_str() {
        "initialize" => ok(
            id,
            json!({
                "protocolVersion": "2025-06-18",
                "serverInfo": { "name": "panchang-mcp", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "tools": {} }
            }),
        ),
        "tools/list" => ok(
            id,
            json!({
                "tools": [
                    {
                        "name": "calculate_panchang_snapshot",
                        "description": "Calculate Panchang angas and local transition times for an observer and local datetime.",
                        "inputSchema": snapshot_schema()
                    },
                    {
                        "name": "list_civil_day_segments",
                        "description": "List tithi, nakshatra, yoga, and karana intervals intersecting one local civil day.",
                        "inputSchema": civil_day_schema()
                    },
                    {
                        "name": "calculate_panchang_day",
                        "description": "Calculate a rich Panchang day object with sunrise, vaara, angas, intervals, hora, rahu kalam, yama gandam, gulika, and abhijit muhurta.",
                        "inputSchema": panchang_day_schema()
                    },
                    {
                        "name": "list_inauspicious_periods",
                        "description": "List South Indian/Tamil daytime caution periods for a date/location: rahu kalam, yama gandam, and gulika kalam.",
                        "inputSchema": panchang_day_schema()
                    }
                ]
            }),
        ),
        "tools/call" => call_tool(id, req.params),
        _ => err(
            id,
            -32601,
            format!("unknown MCP method: {}", req.method),
            None,
        ),
    };
    (StatusCode::OK, JsonResponse(out)).into_response()
}

fn is_authorized(headers: &HeaderMap) -> bool {
    let Some(secret) = configured_shared_secret() else {
        return true;
    };

    let bearer_ok = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().strip_prefix("Bearer "))
        .is_some_and(|candidate| candidate.trim() == secret);

    let password_header_ok = headers
        .get("x-mcp-password")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|candidate| candidate.trim() == secret);

    bearer_ok || password_header_ok
}

fn configured_shared_secret() -> Option<String> {
    std::env::var("MCP_SHARED_SECRET")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn call_tool(id: Option<Value>, params: Option<Value>) -> JsonRpcResponse {
    let Some(params) = params else {
        return err(id, -32602, "missing params".to_string(), None);
    };
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let result = match name {
        "calculate_panchang_snapshot" => serde_json::from_value::<SnapshotRequest>(args)
            .map_err(|e| e.to_string())
            .and_then(|r| snapshot(r).map_err(|e| e.to_string()))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "list_civil_day_segments" => serde_json::from_value::<CivilDayRequest>(args)
            .map_err(|e| e.to_string())
            .and_then(|r| civil_day(r).map_err(|e| e.to_string()))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "calculate_panchang_day" => serde_json::from_value::<PanchangDayRequest>(args)
            .map_err(|e| e.to_string())
            .and_then(|r| panchang_day(r).map_err(|e| e.to_string()))
            .and_then(|r| serde_json::to_value(r).map_err(|e| e.to_string())),
        "list_inauspicious_periods" => serde_json::from_value::<PanchangDayRequest>(args)
            .map_err(|e| e.to_string())
            .and_then(|r| panchang_day(r).map_err(|e| e.to_string()))
            .and_then(|r| {
                serde_json::to_value(json!({
                    "date": r.date,
                    "timezone": r.timezone,
                    "day_mode": r.day_mode,
                    "sunrise_local": r.sunrise_local,
                    "sunset_local": r.sunset_local,
                    "periods": r.inauspicious_periods
                }))
                .map_err(|e| e.to_string())
            }),
        _ => return err(id, -32602, format!("unknown tool: {name}"), None),
    };
    match result {
        Ok(value) => ok(
            id,
            json!({ "content": [{ "type": "text", "text": value.to_string() }], "structuredContent": value }),
        ),
        Err(message) => err(
            id,
            -32000,
            "tool call failed".to_string(),
            Some(json!({ "message": message })),
        ),
    }
}

fn ok(id: Option<Value>, result: Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: Some(result),
        error: None,
    }
}

fn err(id: Option<Value>, code: i32, message: String, data: Option<Value>) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0",
        id,
        result: None,
        error: Some(JsonRpcError {
            code,
            message,
            data,
        }),
    }
}

fn snapshot_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "when_local": {
                "type": "string",
                "description": "Local datetime: RFC3339 with offset, or YYYY-MM-DDTHH:MM:SS (wall time in the given timezone). Any civil date the parser accepts; no artificial ±100-year window."
            },
            "timezone": { "type": "string", "description": "IANA timezone, e.g. Asia/Kolkata" },
            "latitude": { "type": "number" },
            "longitude": { "type": "number" },
            "ayanamsha": { "type": "string", "enum": ["lahiri", "lahiri_alt_stub", "raman"] },
            "engine": { "type": "string", "enum": ["meeus", "surya_mean"] }
        },
        "required": ["when_local", "timezone", "latitude", "longitude"]
    })
}

fn civil_day_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "date": {
                "type": "string",
                "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
                "description": "ISO civil date YYYY-MM-DD. Past and future dates are allowed (no fixed ±100y cap)."
            },
            "timezone": { "type": "string" },
            "latitude": { "type": "number" },
            "longitude": { "type": "number" },
            "ayanamsha": { "type": "string", "enum": ["lahiri", "lahiri_alt_stub", "raman"] },
            "engine": { "type": "string", "enum": ["meeus", "surya_mean"] }
        },
        "required": ["date", "timezone", "latitude", "longitude"]
    })
}

fn panchang_day_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "date": {
                "type": "string",
                "pattern": "^\\d{4}-\\d{2}-\\d{2}$",
                "description": "ISO civil date YYYY-MM-DD. Past and future dates are allowed (no fixed ±100y cap)."
            },
            "timezone": { "type": "string", "description": "IANA timezone" },
            "latitude": { "type": "number" },
            "longitude": { "type": "number" },
            "day_mode": { "type": "string", "enum": ["civil_midnight", "sunrise_day"], "description": "civil_midnight preserves UI day semantics; sunrise_day anchors the Panchang day from sunrise to next sunrise." },
            "ayanamsha": { "type": "string", "enum": ["lahiri", "lahiri_alt_stub", "raman"] },
            "engine": { "type": "string", "enum": ["meeus", "surya_mean"] }
        },
        "required": ["date", "timezone", "latitude", "longitude"]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn structured_from_tool(name: &str, args: Value) -> Value {
        let response = call_tool(
            Some(json!(1)),
            Some(json!({
                "name": name,
                "arguments": args
            })),
        );
        let envelope = serde_json::to_value(response).expect("serialize JSON-RPC response");
        assert!(
            envelope.get("error").is_none(),
            "tool returned error: {}",
            envelope
        );
        envelope
            .pointer("/result/structuredContent")
            .cloned()
            .expect("structuredContent")
    }

    #[test]
    fn snapshot_tool_bangalore_regression() {
        let out = structured_from_tool(
            "calculate_panchang_snapshot",
            json!({
                "when_local": "2026-04-30T12:00:00",
                "timezone": "Asia/Kolkata",
                "latitude": 12.97,
                "longitude": 77.59,
                "ayanamsha": "lahiri",
                "engine": "meeus"
            }),
        );

        assert_eq!(out["angas"]["tithi_name"], "Chaturdashi");
        assert_eq!(out["angas"]["nakshatra_name"], "Chitra");
        assert_eq!(out["angas"]["sun_rashi_name"], "Mesha");
        assert_eq!(out["angas"]["moon_rashi_name"], "Kanya");
        let jd = out["jd_ut"].as_f64().expect("jd_ut");
        assert!((jd - 2461160.7708333335).abs() < 1e-6, "jd_ut={jd}");
    }

    #[test]
    fn panchang_day_tool_bangalore_regression() {
        let out = structured_from_tool(
            "calculate_panchang_day",
            json!({
                "date": "2026-04-30",
                "timezone": "Asia/Kolkata",
                "latitude": 12.97,
                "longitude": 77.59,
                "day_mode": "sunrise_day",
                "ayanamsha": "lahiri",
                "engine": "meeus"
            }),
        );

        assert_eq!(out["day_mode"], "sunrise_day");
        assert_eq!(out["tamil_calendar"]["solar_month_name"], "Chithirai");
        assert_eq!(out["tamil_calendar"]["tamil_year_name"], "Parabhava");
        assert_eq!(
            out["inauspicious_periods"]
                .as_array()
                .expect("inauspicious")
                .len(),
            3
        );
        assert_eq!(
            out["auspicious_periods"]
                .as_array()
                .expect("auspicious")
                .len(),
            1
        );
        assert_eq!(out["hora"].as_array().expect("hora").len(), 24);
        assert!(
            !out["tithi_intervals"]
                .as_array()
                .expect("tithi intervals")
                .is_empty()
        );
        assert!(
            !out["nakshatra_intervals"]
                .as_array()
                .expect("nakshatra intervals")
                .is_empty()
        );
    }

    #[test]
    fn unknown_tool_returns_json_rpc_error() {
        let response = call_tool(
            Some(json!("bad-tool")),
            Some(json!({
                "name": "not_a_real_tool",
                "arguments": {}
            })),
        );
        let envelope = serde_json::to_value(response).expect("serialize JSON-RPC response");
        assert_eq!(envelope["error"]["code"], -32602);
        assert_eq!(envelope["id"], "bad-tool");
    }
}
