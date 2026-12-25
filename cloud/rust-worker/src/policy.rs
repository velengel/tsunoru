use crate::{
    ApiError, ApiResult,
    organizer_auth::{Config, Organizer},
    valid_origin,
};
use worker::{Env, Method, Request};

pub(crate) fn check_origin(request: &Request, env: &Env) -> ApiResult<()> {
    let origin = env
        .var("APP_ORIGIN")
        .map_err(|_| ApiError::new(503, "auth_unavailable"))?
        .to_string();
    if !valid_origin(&origin) {
        return Err(ApiError::new(503, "auth_unavailable"));
    }
    let sent = request.headers().get("origin")?;
    if sent.as_ref().is_some_and(|value| value != &origin)
        || (sent.is_none()
            && !matches!(
                request.method(),
                Method::Get | Method::Head | Method::Options
            ))
    {
        return Err(ApiError::new(403, "origin_forbidden"));
    }
    Ok(())
}

pub(crate) async fn authorize(
    request: &Request,
    env: &Env,
    method: &Method,
    segments: &[&str],
) -> ApiResult<Option<Organizer>> {
    let protected = matches!(
        (method, segments),
        (Method::Post, ["", "api", "events"])
            | (Method::Get, ["", "api", "events", _, "responses"])
            | (Method::Delete, ["", "api", "events", _])
            | (
                Method::Delete,
                ["", "api", "events", _, "responses", _, "capability"]
            )
    );
    if !protected {
        return Ok(None);
    }
    let owner = Config::read(env)?.authorize(request, env).await?;
    if *method == Method::Post
        && request.headers().get("x-creation-scope")? != Some(owner.storage_scope())
    {
        return Err(ApiError::new(403, "account_changed"));
    }
    Ok(Some(owner))
}

pub(crate) fn operation(method: &Method, segments: &[&str]) -> Option<&'static str> {
    match (method, segments) {
        (Method::Post, ["", "api", "events"]) => Some("create"),
        (Method::Post, ["", "api", "events", _, "responses"]) => Some("response"),
        (Method::Get, ["", "api", "events", _])
        | (Method::Get, ["", "api", "events", _, "responses"]) => Some("read"),
        (Method::Delete, ["", "api", "events", _])
        | (Method::Delete, ["", "api", "events", _, "responses", _, "capability"]) => {
            Some("manage")
        }
        _ => None,
    }
}
