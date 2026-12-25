use crate::{enforce_rate_limit, hash};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use rsa::signature::Verifier;
use rsa::{
    BigUint, RsaPublicKey,
    pkcs1v15::{Signature, VerifyingKey},
};
use serde::Deserialize;
use sha2::Sha256;
use worker::wasm_bindgen::JsValue;
use worker::{D1Database, D1Result, Date, Env, Fetch, Method, Request, Response};

use crate::{ApiError, ApiResult, body, capability_valid, json_response, valid_origin};

const COOKIE: &str = "__Host-tsunoru_organizer";
const LIFETIME_SECONDS: u64 = 12 * 60 * 60;
const GOOGLE_JWKS: &str = "https://www.googleapis.com/oauth2/v3/certs";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    id_token: String,
    nonce: String,
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    sub: String,
    aud: String,
    exp: u64,
    nonce: Option<String>,
}

#[derive(Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Deserialize)]
struct Jwk {
    kid: String,
    kty: String,
    alg: String,
    n: String,
    e: String,
}

fn now() -> u64 {
    Date::now().as_millis() / 1_000
}

const UNAVAILABLE: ApiError = ApiError::new(503, "auth_unavailable");
const UNAUTHORIZED: ApiError = ApiError::new(401, "unauthorized");

pub(crate) struct Config {
    client: String,
    secret: String,
    origin: String,
    owners: Vec<String>,
}

fn owner_hash(subject: &str) -> String {
    hash(&format!("google-sub:v1\n{subject}"))
}

impl Config {
    pub(crate) fn read(env: &Env) -> ApiResult<Self> {
        let client = env
            .var("GOOGLE_CLIENT_ID")
            .map_err(|_| UNAVAILABLE)?
            .to_string();
        let origin = env.var("APP_ORIGIN").map_err(|_| UNAVAILABLE)?.to_string();
        let secret = env
            .secret("ORGANIZER_SESSION_SECRET")
            .map_err(|_| UNAVAILABLE)?
            .to_string();
        let list = env
            .secret("INVITED_GOOGLE_SUBS")
            .map_err(|_| UNAVAILABLE)?
            .to_string();
        let subjects: Vec<String> = serde_json::from_str(&list).map_err(|_| UNAVAILABLE)?;
        let client_valid = client
            .strip_suffix(".apps.googleusercontent.com")
            .is_some_and(|id| {
                !id.is_empty()
                    && id.len() <= 255
                    && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            });
        if !client_valid
            || !capability_valid(&secret)
            || !valid_origin(&origin)
            || subjects.is_empty()
            || subjects.iter().any(|s| {
                s.is_empty()
                    || s.len() > 255
                    || !s
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            })
        {
            return Err(UNAVAILABLE);
        }
        Ok(Self {
            client,
            origin,
            secret,
            owners: subjects.iter().map(|s| owner_hash(s)).collect(),
        })
    }

    pub(crate) fn public(&self) -> ApiResult<Response> {
        json_response(200, &serde_json::json!({"client_id": self.client}))
    }

    fn digest(&self, purpose: &str, value: &str) -> ApiResult<String> {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(self.secret.as_bytes()).map_err(|_| UNAVAILABLE)?;
        mac.update(
            format!(
                "tsunoru-organizer:v2\n{}\n{}\n{purpose}\n{value}",
                self.origin, self.client
            )
            .as_bytes(),
        );
        Ok(format!("{:x}", mac.finalize().into_bytes()))
    }

    fn session_hash(&self, request: &Request) -> ApiResult<Option<String>> {
        let cookies = request.headers().get("cookie")?.unwrap_or_default();
        let mut values = cookies.split(';').filter_map(|entry| {
            let (name, value) = entry.trim().split_once('=')?;
            (name == COOKIE).then_some(value)
        });
        let Some(value) = values.next() else {
            return Ok(None);
        };
        if values.next().is_some() {
            return Err(UNAUTHORIZED);
        }
        let Some(key) = value.strip_prefix("v2.").filter(|k| capability_valid(k)) else {
            return Ok(None);
        };
        self.digest("session", key).map(Some)
    }

    pub(crate) async fn authorize(&self, request: &Request, env: &Env) -> ApiResult<Organizer> {
        let session = self.session_hash(request)?.ok_or(UNAUTHORIZED)?;
        #[derive(Deserialize)]
        struct Row {
            owner_hash: String,
        }
        let row = env.d1("DB")?.prepare("SELECT owner_hash FROM organizer_sessions WHERE session_hash=?1 AND revoked=0 AND expires_at>?2")
            .bind(&[session.as_str().into(), now().to_string().into()])?
            .first::<Row>(None).await?.ok_or(UNAUTHORIZED)?;
        if !self.owners.contains(&row.owner_hash) {
            return Err(UNAUTHORIZED);
        }
        Ok(Organizer {
            owner: row.owner_hash,
            session,
        })
    }
}

pub(crate) struct Organizer {
    owner: String,
    session: String,
}

impl Organizer {
    // Ingress authentication can be stale by the time a body has been read.
    // Use one cutoff and the same transactional session snapshot for the entire
    // graph. Every write selects from active or compares against its owner.
    pub(crate) async fn batch(
        &self,
        db: &D1Database,
        operations: Vec<(&str, Vec<JsValue>)>,
    ) -> ApiResult<Vec<D1Result>> {
        const ACTIVE: &str = "WITH active AS (
            SELECT owner_hash FROM organizer_sessions
            WHERE session_hash=? AND owner_hash=? AND revoked=0 AND expires_at>?
        )";
        let args = [
            self.session.as_str().into(),
            self.owner.as_str().into(),
            now().to_string().into(),
        ];
        let mut statements = vec![
            db.prepare(format!("{ACTIVE} SELECT 1 AS ok FROM active"))
                .bind(&args)?,
        ];
        for (sql, params) in operations {
            let mut values = args.to_vec();
            values.extend(params);
            statements.push(db.prepare(format!("{ACTIVE} {sql}")).bind(&values)?);
        }
        let mut result = db.batch(statements).await?;
        if result.remove(0).results::<serde_json::Value>()?.is_empty() {
            return Err(UNAUTHORIZED);
        }
        Ok(result)
    }

    // A separate, non-authorizing browser partition; never return the DB owner key.
    pub(crate) fn storage_scope(&self) -> String {
        hash(&format!("creation-storage:v2\n{}", self.owner))
    }
}

fn parse_token(token: &str) -> ApiResult<(&str, &str, &str)> {
    let parts: Vec<_> = token.split('.').collect();
    let [header, payload, signature] = parts.as_slice() else {
        return Err(ApiError::new(401, "invalid_identity"));
    };
    if header.len() > 4096 || payload.len() > 8192 || signature.len() > 4096 {
        return Err(ApiError::new(401, "invalid_identity"));
    }
    Ok((header, payload, signature))
}

fn verify_claims_at(
    claims: Claims,
    client_id: &str,
    nonce: &str,
    current_time: u64,
) -> ApiResult<String> {
    if !(claims.iss == "https://accounts.google.com" || claims.iss == "accounts.google.com")
        || claims.aud != client_id
        || claims.sub.is_empty()
        || claims.sub.len() > 255
        || claims.exp <= current_time
        || claims.exp > current_time + LIFETIME_SECONDS
        || claims.nonce.as_deref() != Some(nonce)
    {
        return Err(ApiError::new(401, "invalid_identity"));
    }
    Ok(claims.sub)
}

fn verify_claims(claims: Claims, client_id: &str, nonce: &str) -> ApiResult<String> {
    verify_claims_at(claims, client_id, nonce, now())
}

async fn verify_id_token(token: &str, client_id: &str, nonce: &str) -> ApiResult<String> {
    let (header, payload, signature) = parse_token(token)?;
    let header_bytes = URL_SAFE_NO_PAD
        .decode(header)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let header_json: serde_json::Value = serde_json::from_slice(&header_bytes)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    if header_json.get("alg").and_then(|v| v.as_str()) != Some("RS256") {
        return Err(ApiError::new(401, "invalid_identity"));
    }
    let kid = header_json
        .get("kid")
        .and_then(|v| v.as_str())
        .ok_or(ApiError::new(401, "invalid_identity"))?;
    let claims: Claims = serde_json::from_slice(&payload_bytes)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let mut response = Fetch::Url(
        GOOGLE_JWKS
            .parse()
            .map_err(|_| ApiError::new(503, "auth_unavailable"))?,
    )
    .send()
    .await
    .map_err(|_| ApiError::new(503, "auth_unavailable"))?;
    if response.status_code() != 200 {
        return Err(ApiError::new(503, "auth_unavailable"));
    }
    let jwks: Jwks = response
        .json()
        .await
        .map_err(|_| ApiError::new(503, "auth_unavailable"))?;
    let key = jwks
        .keys
        .into_iter()
        .find(|k| k.kid == kid && k.kty == "RSA" && k.alg == "RS256")
        .ok_or(ApiError::new(401, "invalid_identity"))?;
    let n = URL_SAFE_NO_PAD
        .decode(key.n)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let e = URL_SAFE_NO_PAD
        .decode(key.e)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let public = RsaPublicKey::new(BigUint::from_bytes_be(&n), BigUint::from_bytes_be(&e))
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    let verifying = VerifyingKey::<Sha256>::new(public);
    let signature = Signature::try_from(sig_bytes.as_slice())
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    verifying
        .verify(format!("{header}.{payload}").as_bytes(), &signature)
        .map_err(|_| ApiError::new(401, "invalid_identity"))?;
    verify_claims(claims, client_id, nonce)
}

pub(crate) async fn route(request: &mut Request, env: &Env) -> ApiResult<Response> {
    let config = Config::read(env)?;
    match request.method() {
        Method::Post => {
            enforce_rate_limit(request, env, "login").await?;
            let login: Login = body(request).await?;
            if !capability_valid(&login.nonce) {
                return Err(ApiError::new(401, "invalid_identity"));
            }
            let subject = verify_id_token(&login.id_token, &config.client, &login.nonce).await?;
            let owner = owner_hash(&subject);
            if !config.owners.contains(&owner) {
                return Err(ApiError::new(403, "not_invited"));
            }
            let key = config.digest("issue", &login.id_token)?;
            let session = config.digest("session", &key)?;
            let nonce = hash(&format!("{owner}\n{}", login.nonce));
            let expiry = now() + LIFETIME_SECONDS;
            // Keep revoked rows until the signed identity has also expired.
            let result = env.d1("DB")?.prepare("INSERT INTO organizer_sessions(session_hash,owner_hash,nonce_hash,expires_at) VALUES(?1,?2,?3,?4) ON CONFLICT(nonce_hash) DO NOTHING")
                .bind(&[session.into(), owner.into(), nonce.into(), expiry.to_string().into()])?
                .run().await?;
            if result.meta()?.and_then(|m| m.changes) != Some(1) {
                return Err(UNAUTHORIZED);
            }
            let mut response = json_response(200, &serde_json::json!({"authenticated": true}))?;
            response.headers_mut().set("Set-Cookie", &format!(
                "{COOKIE}=v2.{key}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={LIFETIME_SECONDS}"
            ))?;
            Ok(response)
        }
        Method::Get => {
            let owner = config.authorize(request, env).await?;
            json_response(
                200,
                &serde_json::json!({"authenticated": true, "storage_scope": owner.storage_scope()}),
            )
        }
        Method::Delete => {
            if let Some(session) = config.session_hash(request)? {
                env.d1("DB")?
                    .prepare("UPDATE organizer_sessions SET revoked=1 WHERE session_hash=?1")
                    .bind(&[session.into()])?
                    .run()
                    .await?;
            }
            let mut response = json_response(200, &serde_json::json!({"authenticated": false}))?;
            response.headers_mut().set(
                "Set-Cookie",
                &format!("{COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"),
            )?;
            Ok(response)
        }
        _ => Err(ApiError::new(405, "method_not_allowed")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_wrong_issuer_audience_and_expiry() {
        let base = base_claim();
        assert!(verify_claims_at(base, "client", "nonce", 100).is_ok());
        assert!(
            verify_claims_at(
                Claims {
                    iss: "evil".into(),
                    ..base_claim()
                },
                "client",
                "nonce",
                100
            )
            .is_err()
        );
        assert!(
            verify_claims_at(
                Claims {
                    aud: "other".into(),
                    ..base_claim()
                },
                "client",
                "nonce",
                100
            )
            .is_err()
        );
        assert!(
            verify_claims_at(
                Claims {
                    exp: 99,
                    ..base_claim()
                },
                "client",
                "nonce",
                100
            )
            .is_err()
        );
    }
    #[test]
    fn restore_wait_covers_the_longest_accepted_id_token_even_without_nonce_history() {
        // The runbook requires 12 hours from the last possible successful login.
        // Pin that operational limit independently of the implementation.
        let stopped_at = 1_800_000_000;
        let reopen_at = stopped_at + 43_200;
        let check = |exp, at| {
            verify_claims_at(
                Claims {
                    exp,
                    ..base_claim()
                },
                "client",
                "nonce",
                at,
            )
            .is_ok()
        };
        assert!(check(reopen_at, stopped_at));
        assert!(!check(reopen_at + 1, stopped_at));
        assert!(check(reopen_at, reopen_at - 1));
        assert!(!check(reopen_at, reopen_at));
        assert!(!check(reopen_at, reopen_at + 1));
    }

    fn base_claim() -> Claims {
        Claims {
            iss: "https://accounts.google.com".into(),
            sub: "123".into(),
            aud: "client".into(),
            exp: 160,
            nonce: Some("nonce".into()),
        }
    }
}
