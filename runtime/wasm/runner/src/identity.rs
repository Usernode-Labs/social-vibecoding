//! Homeroom's identity tokens: RS256 for a person (USERNODE_JWT_PUBLIC_KEY),
//! ES256 for a guest (USERNODE_GUEST_JWT_PUBLIC_KEY, optional).
//!
//! A person's token comes back on every request for an hour, and each request
//! checked it twice (the runner's own check, then the app's
//! `jsonwebtoken.verify`): two RSA verifications per request, about 4% of the
//! runner's CPU (profiled on the test VM, 30 Nov 2026). So what passed is kept:
//! a request's check until the token's `exp` (after it, the full check runs
//! again and fails), the app's signature-only check for ten minutes (a
//! signature never stops being valid). What failed is never kept: a bad token
//! is checked in full every time. Both are bounded.

use jsonwebtoken::{decode, decode_header, Algorithm, DecodingKey, Validation};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use wasm_common::pass::now_s;

/// Tokens kept per kind; past it, the table starts again.
const KEEP: usize = 4096;
/// How long a valid signature is kept for the app's own check.
const SIGNATURE_KEPT_S: u64 = 600;

pub struct Identity {
    user: Option<DecodingKey>,
    guest: Option<DecodingKey>,
    /// The PEMs, handed to the app as its environment says they would be.
    pub user_pem: Option<String>,
    pub guest_pem: Option<String>,
    /// (token, app) that passed `check_request`: its claims, and until when (its `exp`).
    checked: Mutex<HashMap<(String, u64), (Value, u64)>>,
    /// Tokens whose signature passed `verify_signature`: (claims, alg, until when).
    signed: Mutex<HashMap<String, (Value, &'static str, u64)>>,
}

fn keep<K: std::hash::Hash + Eq, V>(map: &Mutex<HashMap<K, V>>, k: K, v: V) {
    let mut m = map.lock().unwrap();
    if m.len() >= KEEP {
        m.clear();
    }
    m.insert(k, v);
}

impl Identity {
    pub fn new(user_pem: Option<String>, guest_pem: Option<String>) -> anyhow::Result<Self> {
        let user = match &user_pem {
            Some(p) => Some(DecodingKey::from_rsa_pem(p.as_bytes()).map_err(|e| anyhow::anyhow!("USERNODE_JWT_PUBLIC_KEY: {e}"))?),
            None => None,
        };
        let guest = match &guest_pem {
            Some(p) => Some(DecodingKey::from_ec_pem(p.as_bytes()).map_err(|e| anyhow::anyhow!("USERNODE_GUEST_JWT_PUBLIC_KEY: {e}"))?),
            None => None,
        };
        Ok(Identity { user, guest, user_pem, guest_pem, checked: Mutex::new(HashMap::new()), signed: Mutex::new(HashMap::new()) })
    }

    /// The request's identity: a person's token for this app, checked in
    /// full (signature, issuer `usernode`, audience `usernode:app:<app>`,
    /// expiry). None for anything else.
    pub fn check_request(&self, token: &str, app: u64) -> Option<Value> {
        self.check_request_at(token, app, now_s())
    }

    fn check_request_at(&self, token: &str, app: u64, now: u64) -> Option<Value> {
        let key = self.user.as_ref()?;
        let k = (token.to_string(), app);
        if let Some((claims, until)) = self.checked.lock().unwrap().get(&k) {
            if now < *until {
                return Some(claims.clone());
            }
        }
        let mut v = Validation::new(Algorithm::RS256);
        v.set_issuer(&["usernode"]);
        v.set_audience(&[format!("usernode:app:{app}")]);
        v.leeway = 0;
        v.validate_nbf = true;
        let claims = decode::<Value>(token, key, &v).ok().map(|d| d.claims)?;
        if let Some(exp) = claims.get("exp").and_then(Value::as_u64) {
            keep(&self.checked, k, (claims.clone(), exp));
        }
        Some(claims)
    }

    /// The signature alone, for the app's own jsonwebtoken.verify (which
    /// then checks the claims itself, as jsonwebtoken does): (claims, alg).
    pub fn verify_signature(&self, token: &str) -> Result<(Value, &'static str), String> {
        let now = now_s();
        if let Some((claims, alg, until)) = self.signed.lock().unwrap().get(token) {
            if now < *until {
                return Ok((claims.clone(), alg));
            }
        }
        let r = self.verify_signature_now(token);
        if let Ok((claims, alg)) = &r {
            keep(&self.signed, token.to_string(), (claims.clone(), *alg, now + SIGNATURE_KEPT_S));
        }
        r
    }

    fn verify_signature_now(&self, token: &str) -> Result<(Value, &'static str), String> {
        let header = decode_header(token).map_err(|_| "jwt malformed".to_string())?;
        let (key, alg, name) = match header.alg {
            Algorithm::RS256 => (self.user.as_ref(), Algorithm::RS256, "RS256"),
            Algorithm::ES256 => (self.guest.as_ref(), Algorithm::ES256, "ES256"),
            _ => return Err("invalid algorithm".into()),
        };
        let key = key.ok_or_else(|| "secret or public key must be provided".to_string())?;
        let mut v = Validation::new(alg);
        v.validate_exp = false;
        v.validate_nbf = false;
        v.validate_aud = false;
        v.required_spec_claims.clear();
        v.leeway = 0;
        decode::<Value>(token, key, &v).map(|d| (d.claims, name)).map_err(|e| match e.kind() {
            jsonwebtoken::errors::ErrorKind::InvalidSignature => "invalid signature".to_string(),
            _ => "invalid token".to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_lc_rs::encoding::AsDer;
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::rsa::{KeyPair, KeySize};
    use aws_lc_rs::signature::KeyPair as _;
    use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
    use base64::Engine as _;
    use serde_json::json;

    struct Keys {
        pair: KeyPair,
        pem: String,
    }

    fn keys() -> Keys {
        let pair = KeyPair::generate(KeySize::Rsa2048).unwrap();
        let der = pair.public_key().as_der().unwrap();
        let b64 = STANDARD.encode(der.as_ref());
        let lines: Vec<&str> = b64.as_bytes().chunks(64).map(|c| std::str::from_utf8(c).unwrap()).collect();
        Keys { pem: format!("-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n", lines.join("\n")), pair }
    }

    fn token(k: &Keys, header: serde_json::Value, claims: serde_json::Value) -> String {
        let body = format!("{}.{}", URL_SAFE_NO_PAD.encode(header.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let mut sig = vec![0u8; k.pair.public_modulus_len()];
        k.pair.sign(&aws_lc_rs::signature::RSA_PKCS1_SHA256, &SystemRandom::new(), body.as_bytes(), &mut sig).unwrap();
        format!("{body}.{}", URL_SAFE_NO_PAD.encode(sig))
    }

    fn hs256(secret: &[u8], header: serde_json::Value, claims: serde_json::Value) -> String {
        let body = format!("{}.{}", URL_SAFE_NO_PAD.encode(header.to_string()), URL_SAFE_NO_PAD.encode(claims.to_string()));
        let tag = aws_lc_rs::hmac::sign(&aws_lc_rs::hmac::Key::new(aws_lc_rs::hmac::HMAC_SHA256, secret), body.as_bytes());
        format!("{body}.{}", URL_SAFE_NO_PAD.encode(tag.as_ref()))
    }

    fn claims(aud: &str, exp_in: i64) -> serde_json::Value {
        let now = wasm_common::pass::now_s() as i64;
        json!({ "id": 7, "username": "alice", "pur": "iframe", "iss": "usernode", "aud": aud, "iat": now, "exp": now + exp_in })
    }

    #[test]
    fn the_request_identity() {
        let k = keys();
        let id = Identity::new(Some(k.pem.clone()), None).unwrap();
        let rs = json!({ "alg": "RS256", "typ": "JWT" });
        let good = token(&k, rs.clone(), claims("usernode:app:7", 3600));
        assert_eq!(id.check_request(&good, 7).unwrap()["id"], 7);
        // Another app's audience, another issuer, expired, tampered: refused.
        assert!(id.check_request(&good, 8).is_none(), "audience usernode:app:<app> only");
        assert!(id.check_request(&token(&k, rs.clone(), claims("usernode:app:7:guest", 3600)), 7).is_none());
        let mut other_iss = claims("usernode:app:7", 3600);
        other_iss["iss"] = json!("someone-else");
        assert!(id.check_request(&token(&k, rs.clone(), other_iss), 7).is_none());
        assert!(id.check_request(&token(&k, rs.clone(), claims("usernode:app:7", -10)), 7).is_none(), "expired");
        let (head, rest) = good.split_once('.').unwrap();
        let (_, sig) = rest.split_once('.').unwrap();
        let forged = format!("{head}.{}.{sig}", URL_SAFE_NO_PAD.encode(json!({ "id": 1, "pur": "iframe", "iss": "usernode", "aud": "usernode:app:7", "exp": 9_999_999_999u64 }).to_string()));
        assert!(id.check_request(&forged, 7).is_none(), "a payload edited after signing");
        // Another key's signature.
        let other = keys();
        assert!(id.check_request(&token(&other, rs, claims("usernode:app:7", 3600)), 7).is_none());
    }

    #[test]
    fn wrong_algorithms_are_refused() {
        let k = keys();
        let id = Identity::new(Some(k.pem.clone()), None).unwrap();
        let c = claims("usernode:app:7", 3600);
        // HS256 signed with the public key as the secret (every app knows it): the classic forgery.
        let confused = hs256(k.pem.as_bytes(), json!({ "alg": "HS256", "typ": "JWT" }), c.clone());
        assert!(id.check_request(&confused, 7).is_none());
        assert!(id.verify_signature(&confused).is_err());
        // alg none, and a header saying RS256 over an HMAC.
        let none = format!("{}.{}.", URL_SAFE_NO_PAD.encode(json!({ "alg": "none" }).to_string()), URL_SAFE_NO_PAD.encode(c.to_string()));
        assert!(id.check_request(&none, 7).is_none());
        assert!(id.verify_signature(&none).is_err());
        let lying = hs256(k.pem.as_bytes(), json!({ "alg": "RS256", "typ": "JWT" }), c.clone());
        assert!(id.check_request(&lying, 7).is_none());
        assert!(id.verify_signature(&lying).is_err());
        // ES256 with no guest key configured.
        assert!(id.verify_signature(&token(&k, json!({ "alg": "ES256" }), c.clone())).is_err());
        // The app's own verify: the signature alone, claims as they are.
        let (got, alg) = id.verify_signature(&token(&k, json!({ "alg": "RS256", "typ": "JWT" }), claims("usernode:app:99", -10))).unwrap();
        assert_eq!((got["aud"].as_str(), alg), (Some("usernode:app:99"), "RS256"));
    }

    #[test]
    fn what_passed_is_kept_until_it_expires() {
        let k = keys();
        let id = Identity::new(Some(k.pem.clone()), None).unwrap();
        let rs = json!({ "alg": "RS256", "typ": "JWT" });
        let now = wasm_common::pass::now_s();
        let t = token(&k, rs.clone(), claims("usernode:app:7", 60));
        assert!(id.check_request_at(&t, 7, now).is_some());
        assert_eq!(id.checked.lock().unwrap().len(), 1, "kept");
        assert!(id.check_request_at(&t, 7, now + 30).is_some(), "from the table");
        // Past its time, an entry is not served: the full check runs, and an expired token is refused.
        let expired = token(&k, json!({ "alg": "RS256", "typ": "JWT" }), claims("usernode:app:7", -5));
        id.checked.lock().unwrap().insert((expired.clone(), 7), (json!({ "id": 7 }), now - 1));
        assert!(id.check_request_at(&expired, 7, now).is_none(), "a stale entry is checked again, and refused");
        assert!(id.check_request_at(&t, 8, now).is_none(), "kept for its app only");
        // A failure is never kept.
        let other = keys();
        let bad = token(&other, rs, claims("usernode:app:7", 60));
        assert!(id.check_request_at(&bad, 7, now).is_none());
        assert!(!id.checked.lock().unwrap().contains_key(&(bad.clone(), 7)));
        assert!(id.verify_signature(&bad).is_err());
        assert!(!id.signed.lock().unwrap().contains_key(&bad));
        // The app's own check, kept too.
        assert!(id.verify_signature(&t).is_ok() && id.signed.lock().unwrap().contains_key(&t));
        assert_eq!(id.verify_signature(&t).unwrap().1, "RS256");
    }

    #[test]
    fn no_key_no_identity() {
        let k = keys();
        let id = Identity::new(None, None).unwrap();
        assert!(id.check_request(&token(&k, json!({ "alg": "RS256" }), claims("usernode:app:7", 3600)), 7).is_none());
    }
}

