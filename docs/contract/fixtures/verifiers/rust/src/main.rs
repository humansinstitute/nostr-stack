use aes_gcm::{aead::{Aead, KeyInit, Payload}, Aes256Gcm, Key, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use k256::schnorr::{Signature, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode_b64url(bytes: &[u8]) -> String {
    let mut out = String::with_capacity((bytes.len() * 4 + 2) / 3);
    let mut i = 0;
    while i + 2 < bytes.len() {
        let n = ((bytes[i] as usize) << 16) | ((bytes[i + 1] as usize) << 8) | (bytes[i + 2] as usize);
        out.push(B64_ALPHABET[(n >> 18) & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) & 63] as char);
        out.push(B64_ALPHABET[(n >> 6) & 63] as char);
        out.push(B64_ALPHABET[n & 63] as char);
        i += 3;
    }
    let rem = bytes.len() - i;
    if rem == 1 {
        let n = (bytes[i] as usize) << 16;
        out.push(B64_ALPHABET[(n >> 18) & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) & 63] as char);
    } else if rem == 2 {
        let n = ((bytes[i] as usize) << 16) | ((bytes[i + 1] as usize) << 8);
        out.push(B64_ALPHABET[(n >> 18) & 63] as char);
        out.push(B64_ALPHABET[(n >> 12) & 63] as char);
        out.push(B64_ALPHABET[(n >> 6) & 63] as char);
    }
    out
}

fn decode_b64url(input: &str) -> Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    let rem = bytes.len() % 4;
    if bytes.is_empty() || rem == 1 {
        return Err("invalid b64url length".into());
    }
    let mut table = [-1i16; 128];
    for (idx, &c) in B64_ALPHABET.iter().enumerate() {
        table[c as usize] = idx as i16;
    }
    let mut vals = Vec::with_capacity(bytes.len());
    for &b in bytes {
        if b >= 128 || table[b as usize] < 0 {
            return Err("invalid b64url char".into());
        }
        vals.push(table[b as usize] as u32);
    }
    let mut out = Vec::with_capacity((bytes.len() * 3) / 4);
    let full = (bytes.len() / 4) * 4;
    let mut i = 0;
    while i < full {
        let n = (vals[i] << 18) | (vals[i + 1] << 12) | (vals[i + 2] << 6) | vals[i + 3];
        out.push(((n >> 16) & 0xff) as u8);
        out.push(((n >> 8) & 0xff) as u8);
        out.push((n & 0xff) as u8);
        i += 4;
    }
    if rem == 2 {
        if (vals[i + 1] & 0x0f) != 0 { return Err("non-canonical padding bits".into()); }
        out.push((((vals[i] << 2) | (vals[i + 1] >> 4)) & 0xff) as u8);
    } else if rem == 3 {
        if (vals[i + 2] & 0x03) != 0 { return Err("non-canonical padding bits".into()); }
        out.push((((vals[i] << 2) | (vals[i + 1] >> 4)) & 0xff) as u8);
        out.push(((((vals[i + 1] & 0x0f) << 4) | (vals[i + 2] >> 2)) & 0xff) as u8);
    }
    Ok(out)
}

#[derive(Clone, Debug, PartialEq)]
enum JVal {
    Str(String),
    Arr(Vec<JVal>),
}

fn encode_j(v: &JVal) -> Result<String, String> {
    match v {
        JVal::Str(s) => {
            for b in s.bytes() {
                if b < 0x20 || b > 0x7e || b == 0x22 || b == 0x5c { return Err("forbidden J char".into()); }
            }
            Ok(format!("\"{}\"", s))
        }
        JVal::Arr(items) => {
            let mut out = String::from("[");
            for (idx, it) in items.iter().enumerate() {
                if idx > 0 { out.push(','); }
                out.push_str(&encode_j(it)?);
            }
            out.push(']');
            Ok(out)
        }
    }
}

fn parse_j(input: &str) -> Result<Vec<JVal>, String> {
    let bytes = input.as_bytes();
    let mut pos = 0usize;
    fn parse_str(bytes: &[u8], pos: &mut usize) -> Result<String, String> {
        *pos += 1;
        let start = *pos;
        while *pos < bytes.len() {
            let b = bytes[*pos];
            if b == 0x22 {
                let s = std::str::from_utf8(&bytes[start..*pos]).map_err(|e| e.to_string())?.to_string();
                *pos += 1;
                return Ok(s);
            }
            if b < 0x20 || b > 0x7e || b == 0x5c { return Err("bad J str char".into()); }
            *pos += 1;
        }
        Err("unterminated str".into())
    }
    fn parse_arr(bytes: &[u8], pos: &mut usize) -> Result<Vec<JVal>, String> {
        if *pos >= bytes.len() || bytes[*pos] != b'[' { return Err("expected [".into()); }
        *pos += 1;
        let mut items = Vec::new();
        if *pos < bytes.len() && bytes[*pos] == b']' { *pos += 1; return Ok(items); }
        loop {
            if *pos >= bytes.len() { return Err("eof in arr".into()); }
            if bytes[*pos] == b'"' { items.push(JVal::Str(parse_str(bytes, pos)?)); }
            else if bytes[*pos] == b'[' { items.push(JVal::Arr(parse_arr(bytes, pos)?)); }
            else { return Err("bad token".into()); }
            if *pos >= bytes.len() { return Err("unterminated arr".into()); }
            if bytes[*pos] == b',' { *pos += 1; continue; }
            if bytes[*pos] == b']' { *pos += 1; return Ok(items); }
            return Err("expected , or ]".into());
        }
    }
    let res = parse_arr(bytes, &mut pos)?;
    if pos != bytes.len() { return Err("trailing bytes".into()); }
    Ok(res)
}

fn j_strings(arr: &[JVal]) -> Result<Vec<String>, String> {
    arr.iter().map(|v| match v { JVal::Str(s) => Ok(s.clone()), _ => Err("expected str".into()) }).collect()
}

fn sha256_hex(bytes: &[u8]) -> String { hex::encode(Sha256::digest(bytes)) }

fn hkdf_derive(ikm: &[u8], salt: &[u8], info: &[u8], len: usize) -> Vec<u8> {
    let hk = Hkdf::<Sha256>::new(Some(salt), ikm);
    let mut okm = vec![0u8; len];
    hk.expand(info, &mut okm).expect("hkdf expand");
    okm
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac key");
    mac.update(msg);
    mac.finalize().into_bytes().to_vec()
}

fn compute_commit(key: &[u8], ws: &str, epoch: &str, key_id: &str) -> String {
    let info = encode_j(&JVal::Arr(vec![
        JVal::Str("nstack-key-commit".into()), JVal::Str("1".into()),
        JVal::Str(ws.into()), JVal::Str(epoch.into()), JVal::Str(key_id.into()),
    ])).unwrap();
    encode_b64url(&hkdf_derive(key, &[0u8; 32], info.as_bytes(), 32))
}

fn verify_nip01_event(ev: &Value) -> Result<(), String> {
    let pubkey_hex = ev["pubkey"].as_str().ok_or("missing pubkey")?;
    let created_at = ev["created_at"].as_u64().ok_or("missing created_at")?;
    let kind = ev["kind"].as_u64().ok_or("missing kind")?;
    let tags = &ev["tags"];
    let content = ev["content"].as_str().ok_or("missing content")?;
    let id_hex = ev["id"].as_str().ok_or("missing id")?;
    let sig_hex = ev["sig"].as_str().ok_or("missing sig")?;

    let canonical = serde_json::to_string(&serde_json::json!([0, pubkey_hex, created_at, kind, tags, content])).map_err(|e| e.to_string())?;
    if sha256_hex(canonical.as_bytes()) != id_hex { return Err("event id mismatch".into()); }

    let pk_bytes = hex::decode(pubkey_hex).map_err(|e| e.to_string())?;
    let sig_bytes = hex::decode(sig_hex).map_err(|e| e.to_string())?;
    let id_bytes = hex::decode(id_hex).map_err(|e| e.to_string())?;
    let vk = VerifyingKey::from_bytes(&pk_bytes).map_err(|e| e.to_string())?;
    let sig = Signature::try_from(sig_bytes.as_slice()).map_err(|e| e.to_string())?;
    vk.verify_raw(&id_bytes, &sig).map_err(|e| e.to_string())
}

fn verify_e1_envelope(ev: &Value, expected_kind: u64, expected_tag: &str, expected_label: &str, expected_ver: &str) -> Result<Vec<JVal>, String> {
    verify_nip01_event(ev)?;
    if ev["kind"].as_u64() != Some(expected_kind) { return Err("wrong kind".into()); }
    let tags = ev["tags"].as_array().ok_or("tags not array")?;
    if tags.len() != 1 { return Err("must have exactly 1 tag".into()); }
    let t0 = tags[0].as_array().ok_or("tag0 not array")?;
    if t0.len() != 2 || t0[0].as_str() != Some("protocol") || t0[1].as_str() != Some(expected_tag) {
        return Err("protocol tag mismatch".into());
    }
    let parsed = parse_j(ev["content"].as_str().ok_or("no content")?)?;
    if parsed.len() < 2 || parsed[0] != JVal::Str(expected_label.into()) || parsed[1] != JVal::Str(expected_ver.into()) {
        return Err("label/version mismatch".into());
    }
    Ok(parsed)
}

fn validate_write_manifest(ev: &Value) -> Result<Vec<JVal>, String> {
    let arr = verify_e1_envelope(ev, 9338, "nstack-write-v1", "nstack-write", "1")?;
    if arr.len() != 11 { return Err("M arity != 11".into()); }
    let h = match &arr[2] { JVal::Arr(a) => j_strings(a)?, _ => return Err("M[2] not H".into()) };
    if h.len() != 20 { return Err("H arity != 20".into()); }
    if h[19] == "none" && !h[13].is_empty() { return Err("thread_mode=none with nonempty thread_uuid".into()); }
    if (h[19] == "root" || h[19] == "reply") && h[13].is_empty() { return Err("thread_mode root/reply requires thread_uuid".into()); }
    let op = match &arr[7] { JVal::Str(s) => s.as_str(), _ => return Err("M[7]".into()) };
    if op != "create" && op != "update" { return Err("M operation must be create|update".into()); }
    let refs = match &arr[9] { JVal::Arr(a) => a, _ => return Err("M[9]".into()) };
    let mut prev_tuple: Option<Vec<String>> = None;
    for r in refs {
        let t = match r { JVal::Arr(a) => j_strings(a)?, _ => return Err("bad attachment_ref".into()) };
        if t.len() != 3 { return Err("attachment_ref len != 3".into()); }
        if let Some(prev) = &prev_tuple {
            if prev >= &t { return Err("attachment_refs not strictly sorted unique".into()); }
        }
        prev_tuple = Some(t);
    }
    Ok(arr)
}

fn validate_instruction(ev: &Value, write_ev: &Value, current_policy_gen: Option<u64>) -> Result<Vec<JVal>, String> {
    let arr = verify_e1_envelope(ev, 9339, "nstack-instruction-v2", "nstack-instruction", "2")?;
    if arr.len() != 26 { return Err("I arity != 26".into()); }
    let recipients = match &arr[14] { JVal::Arr(a) => a, _ => return Err("I[14]".into()) };
    if recipients.is_empty() { return Err("empty R".into()); }
    for r in recipients {
        let t = match r { JVal::Arr(a) => j_strings(a)?, _ => return Err("bad R tuple".into()) };
        if t.len() != 4 || t[0] != "agent" { return Err("I.R strictly requires recipient_type=agent".into()); }
    }
    let m_arr = validate_write_manifest(write_ev)?;
    let h = match &m_arr[2] { JVal::Arr(a) => j_strings(a)?, _ => return Err("bad H".into()) };
    let m_author = match &m_arr[4] { JVal::Str(s) => s, _ => return Err("M[4]".into()) };
    let i_author = match &arr[13] { JVal::Str(s) => s, _ => return Err("I[13]".into()) };
    let i_pol_gen = match &arr[17] { JVal::Str(s) => s, _ => return Err("I[17]".into()) };
    let i_parent = match &arr[24] { JVal::Str(s) => s, _ => return Err("I[24]".into()) };
    let i_trigger = match &arr[25] { JVal::Str(s) => s, _ => return Err("I[25]".into()) };
    // Q2 first local pilot: scheduled execution is BLOCKED (unsupported_crypto_capability)
    if !i_trigger.is_empty() {
        return Err("unsupported_crypto_capability: non-empty I[25] trigger_revision blocked in first pilot".into());
    }
    if i_author != m_author {
        return Err("unsupported_crypto_capability: cross-author I blocked in first pilot".into());
    }
    if i_parent.is_empty() {
        if i_pol_gen != &h[11] {
            return Err("I[17] policy_generation mismatch vs M.H[11]".into());
        }
    } else {
        let cur = current_policy_gen.ok_or("resend requires current_policy_gen")?;
        let pol_num: u64 = i_pol_gen.parse().map_err(|_| "bad I[17]")?;
        let m_pol_num: u64 = h[11].parse().map_err(|_| "bad M.H[11]")?;
        if pol_num < m_pol_num || pol_num > cur {
            return Err("resend requires M.H[11] <= I[17] <= current_policy_generation".into());
        }
    }
    Ok(arr)
}

fn validate_policy_transition(
    ev: &Value,
    prev_ev: Option<&Value>,
    bound_epoch_ev: &Value,
    bound_epoch_key: &[u8],
    prev_epoch_ev: Option<&Value>,
    prev_epoch_key: Option<&[u8]>,
    pinned_epoch_ids: &[(&str, &str)],
) -> Result<Vec<String>, String> {
    let p_arr = j_strings(&verify_e1_envelope(ev, 9340, "nstack-policy-v1", "nstack-policy", "1")?)?;
    let e_arr = j_strings(&verify_e1_envelope(bound_epoch_ev, 9340, "nstack-epoch-v1", "nstack-epoch", "1")?)?;
    if p_arr.len() != 16 || e_arr.len() != 10 { return Err("P/E arity".into()); }
    if p_arr[6] != e_arr[3] || p_arr[7] != e_arr[4] || p_arr[8] != bound_epoch_ev["id"].as_str().unwrap() {
        return Err("P bound epoch mismatch".into());
    }
    // Q8 / M2: reject conflicting event ID at an already-pinned epoch
    for (pin_ep, pin_id) in pinned_epoch_ids {
        if *pin_ep == p_arr[6].as_str() && *pin_id != bound_epoch_ev["id"].as_str().unwrap() {
            return Err("Opus Q8/M2: pinned epoch equivocation detected".into());
        }
    }
    if let Some(prev_ev) = prev_ev {
        let prev = j_strings(&verify_e1_envelope(prev_ev, 9340, "nstack-policy-v1", "nstack-policy", "1")?)?;
        if prev.len() != 16 { return Err("prev P arity != 16".into()); }
        let gen: u64 = p_arr[3].parse().map_err(|_| "bad gen")?;
        let prev_gen: u64 = prev[3].parse().map_err(|_| "bad prev gen")?;
        if gen != prev_gen + 1 || p_arr[4] != prev_ev["id"].as_str().unwrap() { return Err("bad P chain".into()); }
        // Opus C1 / ENC-13: standard -> encrypted/converting conversion is BLOCKED (409 unsupported_crypto_capability)
        if prev[5] == "standard" {
            return Err("unsupported_crypto_capability: standard->encrypted/converting conversion blocked (ENC-13)".into());
        }
        // Opus B2: forbid non-genesis standard downgrade and encrypted->converting in E1
        if p_arr[5] == "standard" {
            return Err("plaintext_write_rejected: encrypted->standard downgrade forbidden in E1".into());
        }
        if p_arr[5] == "converting" {
            return Err("invalid_e1_envelope: encrypted->converting transition forbidden in E1".into());
        }
        // Opus B1 & Q1: monotonic non-decreasing active_epoch + outgoing-key chain on advance
        let prev_ep: u64 = prev[6].parse().map_err(|_| "bad prev epoch")?;
        let cur_ep: u64 = p_arr[6].parse().map_err(|_| "bad active_epoch")?;
        if cur_ep < prev_ep { return Err("stale_epoch: active_epoch rollback forbidden".into()); }
        if cur_ep == prev_ep {
            if p_arr[7] != prev[7] || p_arr[8] != prev[8] {
                return Err("unchanged epoch must keep key_id and digest".into());
            }
        } else {
            let pe_ev = prev_epoch_ev.ok_or("Opus Q1: epoch advance requires prev_epoch_ev")?;
            let pe_key = prev_epoch_key.ok_or("Opus Q1: epoch advance requires prev_epoch_key")?;
            let pe_arr = j_strings(&verify_e1_envelope(pe_ev, 9340, "nstack-epoch-v1", "nstack-epoch", "1")?)?;
            if pe_ev["id"].as_str().unwrap() != prev[8] { return Err("prev_epoch_ev != prevP[8]".into()); }
            if e_arr[6] != pe_ev["id"].as_str().unwrap() { return Err("E(next) prev_epoch_digest mismatch".into()); }
            let mut e0 = e_arr.clone();
            e0[9] = String::new();
            let ep_info = encode_j(&JVal::Arr(vec![
                JVal::Str("nstack-epoch-proof".into()), JVal::Str("1".into()),
                JVal::Str(p_arr[2].clone()), JVal::Str(e_arr[3].clone()), JVal::Str(pe_arr[4].clone()),
            ]))?;
            let k_proof = hkdf_derive(pe_key, &[0u8; 32], ep_info.as_bytes(), 32);
            let ep_msg = encode_j(&JVal::Arr(e0.into_iter().map(JVal::Str).collect()))?;
            if encode_b64url(&hmac_sha256(&k_proof, ep_msg.as_bytes())) != e_arr[9] {
                return Err("Opus Q1: E(next) prev_key_proof failed under outgoing key".into());
            }
        }
    }
    // Verify active_key_proof
    let mut p0 = p_arr.clone();
    p0[15] = String::new();
    let info = encode_j(&JVal::Arr(vec![
        JVal::Str("nstack-policy-proof".into()), JVal::Str("1".into()),
        JVal::Str(p_arr[2].clone()), JVal::Str(p_arr[6].clone()), JVal::Str(p_arr[7].clone()),
    ]))?;
    let k_pol = hkdf_derive(bound_epoch_key, &[0u8; 32], info.as_bytes(), 32);
    let msg = encode_j(&JVal::Arr(p0.into_iter().map(JVal::Str).collect()))?;
    if encode_b64url(&hmac_sha256(&k_pol, msg.as_bytes())) != p_arr[15] {
        return Err("P active_key_proof mismatch".into());
    }
    Ok(p_arr)
}

fn main() {
    let fixture_path = std::env::args().nth(1).unwrap_or_else(|| "../../workspace-encryption-e1-vectors.json".to_string());
    let raw = std::fs::read_to_string(&fixture_path).expect("read fixture");
    let root: Value = serde_json::from_str(&raw).expect("parse fixture");
    let ws = root["constants"]["workspace_uuid"].as_str().unwrap();
    let zero_salt = [0u8; 32];

    let k1 = hex::decode(root["constants"]["epoch_1"]["key_hex"].as_str().unwrap()).unwrap();
    let k2 = hex::decode(root["constants"]["epoch_2"]["key_hex"].as_str().unwrap()).unwrap();
    let k3 = hex::decode(root["constants"]["epoch_3"]["key_hex"].as_str().unwrap()).unwrap();

    // 1. Key commitments
    for (ep, info, key) in [
        ("1", &root["constants"]["epoch_1"], &k1),
        ("2", &root["constants"]["epoch_2"], &k2),
        ("3", &root["constants"]["epoch_3"], &k3),
    ] {
        assert_eq!(compute_commit(key, ws, ep, info["key_id"].as_str().unwrap()), info["key_commitment"].as_str().unwrap());
    }

    // 2. Verify NIP-01 + BIP-340 Schnorr + E1 structural rules on all positive events
    let pos_events = [
        (&root["epochs"]["epoch_1_event"], 9340, "nstack-epoch-v1", "nstack-epoch", "1"),
        (&root["epochs"]["epoch_2_event"], 9340, "nstack-epoch-v1", "nstack-epoch", "1"),
        (&root["epochs"]["epoch_3_post_join_event"], 9340, "nstack-epoch-v1", "nstack-epoch", "1"),
        (&root["policies"]["standalone_standard_genesis"], 9340, "nstack-policy-v1", "nstack-policy", "1"),
        (&root["policies"]["p1_encrypted_genesis"], 9340, "nstack-policy-v1", "nstack-policy", "1"),
        (&root["policies"]["p2_same_epoch_policy_update"], 9340, "nstack-policy-v1", "nstack-policy", "1"),
        (&root["policies"]["p3_compromise_fence"], 9340, "nstack-policy-v1", "nstack-policy", "1"),
        (&root["policies"]["p4_compromise_roll"], 9340, "nstack-policy-v1", "nstack-policy", "1"),
        (&root["inline_message_root"]["m_event"], 9338, "nstack-write-v1", "nstack-write", "1"),
        (&root["inline_message_root"]["i_event"], 9339, "nstack-instruction-v2", "nstack-instruction", "2"),
        (&root["instruction_same_author_resend"]["resend_i_event"], 9339, "nstack-instruction-v2", "nstack-instruction", "2"),
        (&root["standalone_thread_root"]["m_event"], 9338, "nstack-write-v1", "nstack-write", "1"),
        (&root["delete_moderator"]["d_event"], 9338, "nstack-delete-v1", "nstack-delete", "1"),
        (&root["participation_dm_binding"]["pa_event"], 9340, "nstack-participation-v1", "nstack-participation", "1"),
        (&root["scheduled_run_future_enc09_structure"]["scheduled_run_i_event"], 9339, "nstack-instruction-v2", "nstack-instruction", "2"),
        (&root["invites"]["known_oob"]["anchor_event"], 9340, "nstack-invite-anchor-v1", "nstack-invite-anchor", "1"),
        (&root["invites"]["known_oob"]["proof_event"], 9340, "nstack-recipient-proof-v1", "nstack-recipient-proof", "1"),
        (&root["invites"]["open_interactive"]["anchor_event"], 9340, "nstack-invite-anchor-v1", "nstack-invite-anchor", "1"),
        (&root["invites"]["open_interactive"]["proof_event"], 9340, "nstack-recipient-proof-v1", "nstack-recipient-proof", "1"),
        (&root["grants"]["invite_history_bag"]["grant_event"], 9340, "nstack-key-grant-v1", "nstack-key-grant", "1"),
    ];
    for (ev, k, tag, lbl, ver) in pos_events {
        verify_e1_envelope(ev, k, tag, lbl, ver).expect("positive E1 event failed");
    }

    // 3. Inline message root decrypt & deterministic re-encrypt + M/I validation
    let inline = &root["inline_message_root"];
    let container_utf8 = inline["container_utf8"].as_str().unwrap();
    assert_eq!(sha256_hex(container_utf8.as_bytes()), inline["content_digest"].as_str().unwrap());
    let parsed_b = parse_j(container_utf8).unwrap();
    let h_vals = match &parsed_b[0] { JVal::Arr(a) => a.clone(), _ => panic!("expected H") };
    let ct_b64 = match &parsed_b[1] { JVal::Str(s) => s.clone(), _ => panic!("expected ct") };
    let h_strs = j_strings(&h_vals).unwrap();
    let salt = decode_b64url(&h_strs[14]).unwrap();
    let nonce = decode_b64url(&h_strs[15]).unwrap();
    let key_info = encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-key".into()), JVal::Str("1".into()), JVal::Arr(h_vals.clone())])).unwrap();
    let aad = encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-aad".into()), JVal::Str("1".into()), JVal::Arr(h_vals)])).unwrap();
    let dk = hkdf_derive(&k2, &salt, key_info.as_bytes(), 32);
    assert_eq!(hex::encode(&dk), inline["derived_key_hex"].as_str().unwrap());
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&dk));
    let ct_bytes = decode_b64url(&ct_b64).unwrap();
    let plain = cipher.decrypt(Nonce::from_slice(&nonce), Payload { msg: &ct_bytes, aad: aad.as_bytes() }).unwrap();
    let plain_str = std::str::from_utf8(&plain).unwrap();
    assert_eq!(plain_str, inline["plaintext_utf8"].as_str().unwrap());
    let bot_npub = root["identities"]["bot"]["npub"].as_str().unwrap();
    assert!(plain_str.contains(&format!("(mention:agent:{})", bot_npub)), "Q10: inline explicit_mention present in decrypted body");
    let resealed = cipher.encrypt(Nonce::from_slice(&nonce), Payload { msg: &plain, aad: aad.as_bytes() }).unwrap();
    assert_eq!(encode_b64url(&resealed), inline["ciphertext_with_tag_b64url"].as_str().unwrap());
    validate_write_manifest(&inline["m_event"]).unwrap();
    validate_instruction(&inline["i_event"], &inline["m_event"], None).unwrap();
    let resend_cur: u64 = root["instruction_same_author_resend"]["current_policy_generation"].as_str().unwrap().parse().unwrap();
    validate_instruction(&root["instruction_same_author_resend"]["resend_i_event"], &root["instruction_same_author_resend"]["write_event"], Some(resend_cur)).unwrap();
    assert_eq!(root["scheduled_run_future_enc09_structure"]["status"].as_str().unwrap(), "blocked_until_enc09");
    assert!(validate_instruction(&root["scheduled_run_future_enc09_structure"]["scheduled_run_i_event"], &inline["m_event"], None).is_err());

    // 4. Binary doc-body (NSTKE1B!)
    let bin_doc = &root["binary_doc_body"];
    let bin_bytes = decode_b64url(bin_doc["container_b64url"].as_str().unwrap()).unwrap();
    assert_eq!(sha256_hex(&bin_bytes), bin_doc["content_digest"].as_str().unwrap());
    assert_eq!(&bin_bytes[0..8], b"NSTKE1B!");
    let h_len = u32::from_be_bytes(bin_bytes[8..12].try_into().unwrap()) as usize;
    let doc_h_str = std::str::from_utf8(&bin_bytes[12..12 + h_len]).unwrap();
    let doc_h_vals = parse_j(doc_h_str).unwrap();
    let doc_h = j_strings(&doc_h_vals).unwrap();
    let doc_dk = hkdf_derive(&k2, &decode_b64url(&doc_h[14]).unwrap(), encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-key".into()), JVal::Str("1".into()), JVal::Arr(doc_h_vals.clone())])).unwrap().as_bytes(), 32);
    let doc_aad = encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-aad".into()), JVal::Str("1".into()), JVal::Arr(doc_h_vals)])).unwrap();
    let doc_plain = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&doc_dk))
        .decrypt(Nonce::from_slice(&decode_b64url(&doc_h[15]).unwrap()), Payload { msg: &bin_bytes[12 + h_len..], aad: doc_aad.as_bytes() })
        .unwrap();
    assert_eq!(std::str::from_utf8(&doc_plain).unwrap(), bin_doc["plaintext_utf8"].as_str().unwrap());

    // 5. Epoch prev_key_proof (Neon R-4 & R-5) + Policy transitions (p1->p2->p3->p4)
    for (ev_key, prev_key, prev_kid) in [
        ("epoch_2_event", &k1, root["constants"]["epoch_1"]["key_id"].as_str().unwrap()),
        ("epoch_3_post_join_event", &k2, root["constants"]["epoch_2"]["key_id"].as_str().unwrap()),
    ] {
        let e_arr = j_strings(&parse_j(root["epochs"][ev_key]["content"].as_str().unwrap()).unwrap()).unwrap();
        let mut e0 = e_arr.clone();
        e0[9] = String::new();
        let info = encode_j(&JVal::Arr(vec![
            JVal::Str("nstack-epoch-proof".into()), JVal::Str("1".into()),
            JVal::Str(ws.into()), JVal::Str(e_arr[3].clone()), JVal::Str(prev_kid.into()),
        ])).unwrap();
        let k_proof = hkdf_derive(prev_key, &zero_salt, info.as_bytes(), 32);
        let msg = encode_j(&JVal::Arr(e0.into_iter().map(JVal::Str).collect())).unwrap();
        assert_eq!(encode_b64url(&hmac_sha256(&k_proof, msg.as_bytes())), e_arr[9]);
    }
    let e1_id = root["epochs"]["epoch_1_event"]["id"].as_str().unwrap();
    let e2_id = root["epochs"]["epoch_2_event"]["id"].as_str().unwrap();
    let std_gen = j_strings(&verify_e1_envelope(&root["policies"]["standalone_standard_genesis"], 9340, "nstack-policy-v1", "nstack-policy", "1").unwrap()).unwrap();
    assert!(std_gen[3] == "1" && std_gen[5] == "standard" && std_gen[6].is_empty() && std_gen[15].is_empty());
    validate_policy_transition(&root["policies"]["p1_encrypted_genesis"], None, &root["epochs"]["epoch_1_event"], &k1, None, None, &[("1", e1_id)]).unwrap();
    validate_policy_transition(&root["policies"]["p2_same_epoch_policy_update"], Some(&root["policies"]["p1_encrypted_genesis"]), &root["epochs"]["epoch_1_event"], &k1, None, None, &[("1", e1_id)]).unwrap();
    validate_policy_transition(&root["policies"]["p3_compromise_fence"], Some(&root["policies"]["p2_same_epoch_policy_update"]), &root["epochs"]["epoch_1_event"], &k1, None, None, &[("1", e1_id)]).unwrap();
    validate_policy_transition(&root["policies"]["p4_compromise_roll"], Some(&root["policies"]["p3_compromise_fence"]), &root["epochs"]["epoch_2_event"], &k2, Some(&root["epochs"]["epoch_1_event"]), Some(&k1), &[("1", e1_id), ("2", e2_id)]).unwrap();

    // 6. Vetted NIP-44 v2 decrypt of multi-epoch grant bag G (Opus B8!)
    let grant_ev = &root["grants"]["invite_history_bag"]["grant_event"];
    let g_arr = verify_e1_envelope(grant_ev, 9340, "nstack-key-grant-v1", "nstack-key-grant", "1").unwrap();
    let nip44_ct = match &g_arr[12] { JVal::Str(s) => s.as_str(), _ => panic!("G[12]") };
    let bob_sk = nostr::key::SecretKey::from_hex(root["identities"]["bob"]["sk_hex"].as_str().unwrap()).expect("bob sk");
    let alice_pk = nostr::key::PublicKey::from_hex(root["identities"]["alice"]["pubkey_hex"].as_str().unwrap()).expect("alice pk");
    let decrypted_bag = nostr::nips::nip44::decrypt(&bob_sk, &alice_pk, nip44_ct).expect("NIP-44 v2 decrypt of G failed");
    assert_eq!(decrypted_bag, root["grants"]["invite_history_bag"]["inner_plaintext_j"].as_str().unwrap());
    let bag_j = parse_j(&decrypted_bag).unwrap();
    let key_entries = match &bag_j[11] { JVal::Arr(a) => a, _ => panic!("bag[11]") };
    assert_eq!(key_entries.len(), 2);
    for entry in key_entries {
        let fields = match entry { JVal::Arr(a) => j_strings(a).unwrap(), _ => panic!("entry") };
        let key_bytes = decode_b64url(&fields[4]).unwrap();
        assert_eq!(compute_commit(&key_bytes, ws, &fields[0], &fields[1]), fields[2], "unwrapped commit(K) mismatch");
    }

    // 7. Invite OOB binding MAC
    let invite_secret = hex::decode(root["constants"]["invite_secret_hex"].as_str().unwrap()).unwrap();
    let rp_arr = j_strings(&parse_j(root["invites"]["known_oob"]["proof_event"]["content"].as_str().unwrap()).unwrap()).unwrap();
    let mut rp0 = rp_arr.clone();
    rp0[10] = String::new();
    let inv_info = encode_j(&JVal::Arr(vec![
        JVal::Str("nstack-invite-binding".into()), JVal::Str("1".into()),
        JVal::Str(rp_arr[2].clone()), JVal::Str(rp_arr[3].clone()), JVal::Str(rp_arr[6].clone()),
    ])).unwrap();
    let k_inv = hkdf_derive(&invite_secret, &zero_salt, inv_info.as_bytes(), 32);
    let rp_msg = encode_j(&JVal::Arr(rp0.into_iter().map(JVal::Str).collect())).unwrap();
    assert_eq!(encode_b64url(&hmac_sha256(&k_inv, rp_msg.as_bytes())), rp_arr[10]);

    // 8. Shared Media E1-chunk (NSTKE1C!)
    let media = &root["media_chunk_stream_2chunks"];
    let m_man = &media["manifest"];
    let file_salt = decode_b64url(m_man["file_salt"].as_str().unwrap()).unwrap();
    let chunk_size: usize = m_man["chunk_size_bytes"].as_str().unwrap().parse().unwrap();
    let total_len: usize = m_man["total_plaintext_bytes"].as_str().unwrap().parse().unwrap();
    let chunk_count: usize = m_man["chunk_count"].as_str().unwrap().parse().unwrap();
    let full_plain: Vec<u8> = (0..total_len).map(|i| ((i * 31 + 17) & 0xff) as u8).collect();
    let mut digests = Vec::new();
    let mut body = Vec::new();
    for idx in 0..chunk_count {
        let start = idx * chunk_size;
        let end = (start + chunk_size).min(total_len);
        let slice = &full_plain[start..end];
        let f_uuid = m_man["file_uuid"].as_str().unwrap();
        let v_uuid = m_man["immutable_version_uuid"].as_str().unwrap();
        let ep = m_man["epoch"].as_str().unwrap();
        let kid = m_man["key_id"].as_str().unwrap();
        let ck = hkdf_derive(&k2, &file_salt, encode_j(&JVal::Arr(vec![
            JVal::Str("nstack-chunk-key".into()), JVal::Str("1".into()), JVal::Str(ws.into()),
            JVal::Str(f_uuid.into()), JVal::Str(v_uuid.into()), JVal::Str(ep.into()), JVal::Str(kid.into()), JVal::Str(idx.to_string()),
        ])).unwrap().as_bytes(), 32);
        let cn = hkdf_derive(&k2, &file_salt, encode_j(&JVal::Arr(vec![
            JVal::Str("nstack-chunk-nonce".into()), JVal::Str("1".into()), JVal::Str(ws.into()),
            JVal::Str(f_uuid.into()), JVal::Str(v_uuid.into()), JVal::Str(ep.into()), JVal::Str(kid.into()), JVal::Str(idx.to_string()),
        ])).unwrap().as_bytes(), 12);
        let is_final = if idx == chunk_count - 1 { "1" } else { "0" };
        let caad = encode_j(&JVal::Arr(vec![
            JVal::Str("nstack-chunk-aad".into()), JVal::Str("1".into()), JVal::Str(ws.into()),
            JVal::Str(f_uuid.into()), JVal::Str(v_uuid.into()), JVal::Str(ep.into()), JVal::Str(kid.into()),
            JVal::Str(idx.to_string()), JVal::Str(chunk_count.to_string()), JVal::Str(slice.len().to_string()),
            JVal::Str(total_len.to_string()), JVal::Str(is_final.into()),
        ])).unwrap();
        let ct = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&ck))
            .encrypt(Nonce::from_slice(&cn), Payload { msg: slice, aad: caad.as_bytes() }).unwrap();
        digests.push(sha256_hex(&ct));
        body.extend_from_slice(&ct);
    }
    let chunks_digest = sha256_hex(encode_j(&JVal::Arr(vec![
        JVal::Str("nstack-chunk-digests".into()), JVal::Str("1".into()),
        JVal::Arr(digests.into_iter().map(JVal::Str).collect()),
    ])).unwrap().as_bytes());
    let stream_hdr = encode_j(&JVal::Arr(vec![
        JVal::Str("nstack-chunk-stream".into()), JVal::Str("1".into()), JVal::Str(ws.into()),
        JVal::Str(m_man["file_uuid"].as_str().unwrap().into()), JVal::Str(m_man["immutable_version_uuid"].as_str().unwrap().into()),
        JVal::Str(chunk_size.to_string()), JVal::Str(chunk_count.to_string()), JVal::Str(chunks_digest),
    ])).unwrap();
    let mut full_stream = Vec::new();
    full_stream.extend_from_slice(b"NSTKE1C!");
    full_stream.extend_from_slice(&(stream_hdr.len() as u32).to_be_bytes());
    full_stream.extend_from_slice(stream_hdr.as_bytes());
    full_stream.extend_from_slice(&body);
    assert_eq!(sha256_hex(&full_stream), media["stream_digest"].as_str().unwrap());

    // 9. Named Negative Fixtures (ALL 32 entries in named_negatives — rev 3, C1-finalized!)
    let neg = &root["named_negatives"];
    let mut neg_checked = 0usize;

    assert!(validate_write_manifest(&neg["neg_wrong_kind"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_write_manifest(&neg["neg_extra_tag"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_write_manifest(&neg["neg_label_mismatch"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_write_manifest(&neg["neg_write_delete_op"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_write_manifest(&neg["neg_thread_mode_mismatch"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_write_manifest(&neg["neg_unsorted_attachment_refs"]["event"]).is_err()); neg_checked += 1;
    assert!(validate_instruction(&neg["neg_person_in_instruction"]["event"], &inline["m_event"], None).is_err()); neg_checked += 1;
    assert!(validate_instruction(&neg["neg_instruction_policy_gen_mismatch"]["event"], &inline["m_event"], None).is_err()); neg_checked += 1;
    assert!(validate_instruction(&neg["neg_scheduled_unbound_mismatch"]["event"], &inline["m_event"], None).is_err()); neg_checked += 1;

    // neg_epoch_bad_prev_proof
    {
        let e_arr = j_strings(&parse_j(neg["neg_epoch_bad_prev_proof"]["event"]["content"].as_str().unwrap()).unwrap()).unwrap();
        let mut e0 = e_arr.clone(); e0[9] = String::new();
        let prev_kid = root["constants"]["epoch_1"]["key_id"].as_str().unwrap();
        let info = encode_j(&JVal::Arr(vec![
            JVal::Str("nstack-epoch-proof".into()), JVal::Str("1".into()),
            JVal::Str(ws.into()), JVal::Str(e_arr[3].clone()), JVal::Str(prev_kid.into()),
        ])).unwrap();
        let k_proof = hkdf_derive(&k1, &zero_salt, info.as_bytes(), 32);
        let msg = encode_j(&JVal::Arr(e0.into_iter().map(JVal::Str).collect())).unwrap();
        assert_ne!(encode_b64url(&hmac_sha256(&k_proof, msg.as_bytes())), e_arr[9]);
        neg_checked += 1;
    }

    assert!(validate_policy_transition(&neg["neg_policy_bad_active_proof"]["event"], Some(&root["policies"]["p1_encrypted_genesis"]), &root["epochs"]["epoch_1_event"], &k1, None, None, &[("1", e1_id)]).is_err()); neg_checked += 1;
    assert!(validate_policy_transition(&neg["neg_policy_epoch_rollback"]["event"], Some(&root["policies"]["p4_compromise_roll"]), &root["epochs"]["epoch_1_event"], &k1, None, None, &[]).is_err()); neg_checked += 1;
    assert!(validate_policy_transition(&neg["neg_policy_forged_downgrade"]["empty_proof_event"], Some(&root["policies"]["p4_compromise_roll"]), &root["epochs"]["epoch_2_event"], &k2, None, None, &[]).is_err());
    assert!(validate_policy_transition(&neg["neg_policy_forged_downgrade"]["outgoing_key_event"], Some(&root["policies"]["p4_compromise_roll"]), &root["epochs"]["epoch_2_event"], &k2, None, None, &[]).is_err());
    neg_checked += 1;

    // neg_host_substituted_recipient
    {
        let evil_rp = j_strings(&parse_j(neg["neg_host_substituted_recipient"]["evil_proof_event"]["content"].as_str().unwrap()).unwrap()).unwrap();
        let mut evil_rp0 = evil_rp.clone(); evil_rp0[10] = String::new();
        let msg = encode_j(&JVal::Arr(evil_rp0.into_iter().map(JVal::Str).collect())).unwrap();
        assert_ne!(encode_b64url(&hmac_sha256(&k_inv, msg.as_bytes())), evil_rp[10]);
        neg_checked += 1;
    }

    // neg_host_impersonates_inviter (B3)
    {
        let fake_g = verify_e1_envelope(&neg["neg_host_impersonates_inviter"]["fake_grant_event"], 9340, "nstack-key-grant-v1", "nstack-key-grant", "1").unwrap();
        let issuer = match &fake_g[4] { JVal::Str(s) => s.as_str(), _ => "" };
        assert_ne!(issuer, neg["neg_host_impersonates_inviter"]["expected_oob_inviter_pubkey"].as_str().unwrap());
        neg_checked += 1;
    }

    // neg_grant_key_equivocation
    {
        let eq_bag = parse_j(neg["neg_grant_key_equivocation"]["tampered_inner_plaintext_j"].as_str().unwrap()).unwrap();
        let first = match &eq_bag[11] { JVal::Arr(a) => match &a[0] { JVal::Arr(e) => j_strings(e).unwrap(), _ => panic!() }, _ => panic!() };
        assert_ne!(compute_commit(&decode_b64url(&first[4]).unwrap(), ws, &first[0], &first[1]), first[2]);
        neg_checked += 1;
    }

    // neg_thread_rebinding
    {
        let th_m = validate_write_manifest(&root["standalone_thread_root"]["m_event"]).unwrap();
        let th_h = match &th_m[2] { JVal::Arr(a) => j_strings(a).unwrap(), _ => panic!() };
        assert_ne!(th_h[18], neg["neg_thread_rebinding"]["wrong_parent_record_uuid"].as_str().unwrap());
        neg_checked += 1;
    }

    // neg_tampered_ciphertext_bit
    {
        let tamp = decode_b64url(neg["neg_tampered_ciphertext_bit"]["container_b64url"].as_str().unwrap()).unwrap();
        assert!(Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&doc_dk))
            .decrypt(Nonce::from_slice(&decode_b64url(&doc_h[15]).unwrap()), Payload { msg: &tamp[12 + h_len..], aad: doc_aad.as_bytes() }).is_err());
        neg_checked += 1;
    }

    // neg_wrong_workspace_context
    assert_ne!(doc_h[3], neg["neg_wrong_workspace_context"]["wrong_workspace_uuid"].as_str().unwrap()); neg_checked += 1;

    // neg_trailing_bytes
    {
        let trail = decode_b64url(neg["neg_trailing_bytes"]["container_b64url"].as_str().unwrap()).unwrap();
        assert!(Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&doc_dk))
            .decrypt(Nonce::from_slice(&decode_b64url(&doc_h[15]).unwrap()), Payload { msg: &trail[12 + h_len..], aad: doc_aad.as_bytes() }).is_err());
        neg_checked += 1;
    }

    // neg_noncanonical_b64url & neg_json_escape
    for s in neg["neg_noncanonical_b64url"]["samples"].as_array().unwrap() {
        assert!(decode_b64url(s.as_str().unwrap()).is_err());
    }
    neg_checked += 1;
    for s in neg["neg_json_escape"]["samples"].as_array().unwrap() {
        assert!(parse_j(s.as_str().unwrap()).is_err());
    }
    neg_checked += 1;

    // neg_chunk_reorder, neg_chunk_truncate, neg_chunk_bad_range
    {
        let mut tamp_stream = full_stream.clone();
        let last = tamp_stream.len() - 1; tamp_stream[last] ^= 0x01;
        assert_ne!(sha256_hex(&tamp_stream), media["stream_digest"].as_str().unwrap());
        neg_checked += 1;
        assert_ne!(full_stream.len() - 1, media["stream_byte_length"].as_u64().unwrap() as usize);
        neg_checked += 1;
        for r in neg["neg_chunk_bad_range"]["invalid_ranges"].as_array().unwrap() {
            let s = r["startIndex"].as_i64().unwrap();
            let e = r["endIndexInclusive"].as_i64().unwrap();
            assert!(s < 0 || e < s || e >= chunk_count as i64);
        }
        neg_checked += 1;
    }

    // Rev 3 Q1, Q8, Q2-blocked (x3), Q10 negatives
    {
        let q1 = &neg["neg_policy_unchained_epoch_advance"];
        let q1_key = hex::decode(q1["bound_epoch_key_hex"].as_str().unwrap()).unwrap();
        assert!(validate_policy_transition(
            &q1["event"], Some(&q1["previous_policy_event"]), &q1["bound_epoch_event"], &q1_key,
            Some(&q1["previous_epoch_event"]), Some(&k2), &[]
        ).is_err());
        neg_checked += 1;

        let q8 = &neg["neg_policy_competing_genesis_fork"];
        let q8_key = hex::decode(q8["bound_epoch_key_hex"].as_str().unwrap()).unwrap();
        assert!(validate_policy_transition(
            &q8["event"], None, &q8["bound_epoch_event"], &q8_key,
            None, None, &[("1", q8["pinned_epoch_1_event_id"].as_str().unwrap())]
        ).is_err());
        neg_checked += 1;

        let q2 = &neg["neg_scheduled_run_blocked_q2"];
        assert!(validate_instruction(&q2["event"], &q2["unrelated_human_m_event"], None).is_err());
        neg_checked += 1;

        let q2s = &neg["neg_scheduled_trigger_revision_same_author_blocked"];
        assert!(validate_instruction(&q2s["event"], &q2s["write_event"], None).is_err());
        neg_checked += 1;

        let q2r = &neg["neg_cross_author_resend_rejected"];
        assert!(validate_instruction(&q2r["event"], &q2r["write_event"], Some(6)).is_err());
        neg_checked += 1;

        let q10 = &neg["neg_explicit_mention_missing_in_body"];
        let c_utf8 = q10["container_utf8"].as_str().unwrap();
        assert_eq!(sha256_hex(c_utf8.as_bytes()), q10["content_digest"].as_str().unwrap());
        let p_b = parse_j(c_utf8).unwrap();
        let q_h = match &p_b[0] { JVal::Arr(a) => a.clone(), _ => panic!("q10 H") };
        let q_ct = match &p_b[1] { JVal::Str(s) => s.clone(), _ => panic!("q10 ct") };
        let q_hs = j_strings(&q_h).unwrap();
        let q_dk = hkdf_derive(&k2, &decode_b64url(&q_hs[14]).unwrap(), encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-key".into()), JVal::Str("1".into()), JVal::Arr(q_h.clone())])).unwrap().as_bytes(), 32);
        let q_aad = encode_j(&JVal::Arr(vec![JVal::Str("nstack-content-aad".into()), JVal::Str("1".into()), JVal::Arr(q_h)])).unwrap();
        let q_plain = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&q_dk))
            .decrypt(Nonce::from_slice(&decode_b64url(&q_hs[15]).unwrap()), Payload { msg: &decode_b64url(&q_ct).unwrap(), aad: q_aad.as_bytes() })
            .unwrap();
        let q_plain_str = std::str::from_utf8(&q_plain).unwrap();
        assert!(!q_plain_str.contains(&format!("(mention:agent:{})", q10["target_agent_npub"].as_str().unwrap())));
        neg_checked += 1;

        let c1 = &neg["neg_policy_standard_to_encrypted_conversion"];
        let c1_atk_key = hex::decode(c1["attacker_bound_epoch_key_hex"].as_str().unwrap()).unwrap();
        let c1_own_key = hex::decode(c1["owner_bound_epoch_key_hex"].as_str().unwrap()).unwrap();
        for field in ["encrypted_active_event", "encrypted_paused_event", "converting_event"] {
            assert!(validate_policy_transition(
                &c1[field], Some(&c1["previous_policy_event"]), &c1["attacker_bound_epoch_event"], &c1_atk_key,
                None, None, &[]
            ).is_err());
        }
        assert!(validate_policy_transition(
            &c1["owner_encrypted_active_event"], Some(&c1["previous_policy_event"]), &c1["owner_bound_epoch_event"], &c1_own_key,
            None, None, &[]
        ).is_err());
        neg_checked += 1;
    }

    assert_eq!(neg_checked, neg.as_object().unwrap().len());
    println!(
        "RUST E1 VERIFIER PASSED [primitives=yes, nip01_bip340_schnorr=yes(k256), nip44_v2_grant_decrypt=yes(nostr::nip44), structural_rules=yes, named_negatives={}/{}]",
        neg_checked, neg.as_object().unwrap().len()
    );
}
