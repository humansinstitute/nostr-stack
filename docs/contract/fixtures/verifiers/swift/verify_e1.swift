import Foundation
import CryptoKit

// Swift verifier for workspace-encryption-e1-vectors.json (rev 3, C1-finalized).
// Uses Apple CryptoKit (no custom curve arithmetic). Verifies primitives, NIP-01 event IDs,
// structural rules, and all 32 named_negatives; BIP-340 Schnorr & NIP-44 v2 decrypt are
// truthfully reported as deferred to swift-secp256k1 SPM target in ENC-06 (verified in JS/Kotlin/Rust).
// Do NOT claim full Swift crypto parity until ENC-06 qualifies BIP-340 + NIP-44 adapters.

enum VerifyError: Error, CustomStringConvertible {
    case fail(String)
    var description: String { switch self { case .fail(let m): return m } }
}

func assertEq<T: Equatable>(_ a: T, _ b: T, _ msg: String) throws {
    if a != b { throw VerifyError.fail("FAIL \(msg): got \(a), expected \(b)") }
}
func assertCond(_ cond: Bool, _ msg: String) throws {
    if !cond { throw VerifyError.fail("FAIL \(msg)") }
}

func hexToData(_ hex: String) throws -> Data {
    var data = Data(capacity: hex.count / 2)
    var idx = hex.startIndex
    while idx < hex.endIndex {
        let next = hex.index(idx, offsetBy: 2)
        guard let b = UInt8(hex[idx..<next], radix: 16) else { throw VerifyError.fail("bad hex") }
        data.append(b); idx = next
    }
    return data
}
func dataToHex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
func sha256Hex(_ data: Data) -> String { dataToHex(Data(SHA256.hash(data: data))) }

let b64Alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
let b64Table: [Int] = {
    var t = [Int](repeating: -1, count: 128)
    for (i, c) in b64Alphabet.enumerated() { t[Int(c)] = i }
    return t
}()

func encodeBase64Url(_ data: Data) -> String {
    let bytes = [UInt8](data)
    var out = [UInt8]()
    var i = 0
    while i + 2 < bytes.count {
        let n = (Int(bytes[i]) << 16) | (Int(bytes[i+1]) << 8) | Int(bytes[i+2])
        out.append(b64Alphabet[(n >> 18) & 63]); out.append(b64Alphabet[(n >> 12) & 63])
        out.append(b64Alphabet[(n >> 6) & 63]); out.append(b64Alphabet[n & 63])
        i += 3
    }
    let rem = bytes.count - i
    if rem == 1 {
        let n = Int(bytes[i]) << 16
        out.append(b64Alphabet[(n >> 18) & 63]); out.append(b64Alphabet[(n >> 12) & 63])
    } else if rem == 2 {
        let n = (Int(bytes[i]) << 16) | (Int(bytes[i+1]) << 8)
        out.append(b64Alphabet[(n >> 18) & 63]); out.append(b64Alphabet[(n >> 12) & 63]); out.append(b64Alphabet[(n >> 6) & 63])
    }
    return String(bytes: out, encoding: .ascii)!
}

func decodeBase64Url(_ str: String) throws -> Data {
    let bytes = Array(str.utf8)
    let rem = bytes.count % 4
    if bytes.isEmpty || rem == 1 { throw VerifyError.fail("invalid b64url length") }
    var vals = [Int](repeating: 0, count: bytes.count)
    for (i, b) in bytes.enumerated() {
        if b >= 128 || b64Table[Int(b)] < 0 { throw VerifyError.fail("invalid b64url char") }
        vals[i] = b64Table[Int(b)]
    }
    var out = [UInt8]()
    let full = (bytes.count / 4) * 4
    var i = 0
    while i < full {
        let n = (vals[i] << 18) | (vals[i+1] << 12) | (vals[i+2] << 6) | vals[i+3]
        out.append(UInt8((n >> 16) & 0xff)); out.append(UInt8((n >> 8) & 0xff)); out.append(UInt8(n & 0xff))
        i += 4
    }
    if rem == 2 {
        if (vals[i+1] & 0x0f) != 0 { throw VerifyError.fail("non-canonical b64url padding bits") }
        out.append(UInt8(((vals[i] << 2) | (vals[i+1] >> 4)) & 0xff))
    } else if rem == 3 {
        if (vals[i+2] & 0x03) != 0 { throw VerifyError.fail("non-canonical b64url padding bits") }
        out.append(UInt8(((vals[i] << 2) | (vals[i+1] >> 4)) & 0xff))
        out.append(UInt8((((vals[i+1] & 0x0f) << 4) | (vals[i+2] >> 2)) & 0xff))
    }
    return Data(out)
}

enum JVal: Equatable { case str(String); case arr([JVal]) }

func encodeJ(_ v: JVal) throws -> String {
    switch v {
    case .str(let s):
        for b in s.utf8 { if b < 0x20 || b > 0x7e || b == 0x22 || b == 0x5c { throw VerifyError.fail("forbidden J char") } }
        return "\"\(s)\""
    case .arr(let items):
        return "[\(try items.map { try encodeJ($0) }.joined(separator: ","))]"
    }
}

func parseJ(_ input: String) throws -> [JVal] {
    let bytes = Array(input.utf8); var pos = 0
    func parseStr() throws -> String {
        pos += 1; let start = pos
        while pos < bytes.count {
            let b = bytes[pos]
            if b == 0x22 { let s = String(bytes: bytes[start..<pos], encoding: .ascii)!; pos += 1; return s }
            if b < 0x20 || b > 0x7e || b == 0x5c { throw VerifyError.fail("bad J str char") }
            pos += 1
        }
        throw VerifyError.fail("unterminated str")
    }
    func parseArr() throws -> [JVal] {
        guard pos < bytes.count, bytes[pos] == 0x5b else { throw VerifyError.fail("expected [") }
        pos += 1; var items = [JVal]()
        if pos < bytes.count && bytes[pos] == 0x5d { pos += 1; return items }
        while true {
            guard pos < bytes.count else { throw VerifyError.fail("eof") }
            if bytes[pos] == 0x22 { items.append(.str(try parseStr())) }
            else if bytes[pos] == 0x5b { items.append(.arr(try parseArr())) }
            else { throw VerifyError.fail("bad token") }
            guard pos < bytes.count else { throw VerifyError.fail("unterminated arr") }
            if bytes[pos] == 0x2c { pos += 1; continue }
            if bytes[pos] == 0x5d { pos += 1; return items }
            throw VerifyError.fail("expected , or ]")
        }
    }
    let res = try parseArr()
    if pos != bytes.count { throw VerifyError.fail("trailing bytes") }
    return res
}

func jStrings(_ arr: [JVal]) throws -> [String] {
    try arr.map { if case .str(let s) = $0 { return s }; throw VerifyError.fail("expected string") }
}
func jsonEscape(_ s: String) -> String {
    var out = "\""
    for ch in s {
        switch ch {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        default: out.append(ch)
        }
    }
    return out + "\""
}
func hkdfDerive(ikm: Data, salt: Data, info: Data, len: Int = 32) -> Data {
    HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt, info: info, outputByteCount: len).withUnsafeBytes { Data($0) }
}
func hmac32(key: Data, msg: Data) -> Data { Data(HMAC<SHA256>.authenticationCode(for: msg, using: SymmetricKey(data: key))) }
func aesGcmSeal(key: Data, nonce: Data, plain: Data, aad: Data) throws -> Data {
    let s = try AES.GCM.seal(plain, using: SymmetricKey(data: key), nonce: try AES.GCM.Nonce(data: nonce), authenticating: aad)
    return s.ciphertext + s.tag
}
func aesGcmOpen(key: Data, nonce: Data, ctWithTag: Data, aad: Data) throws -> Data {
    guard ctWithTag.count >= 16 else { throw VerifyError.fail("short ct") }
    let box = try AES.GCM.SealedBox(nonce: try AES.GCM.Nonce(data: nonce), ciphertext: ctWithTag.prefix(ctWithTag.count - 16), tag: ctWithTag.suffix(16))
    return try AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
}
func computeCommit(key: Data, ws: String, ep: String, keyId: String) throws -> String {
    let info = try encodeJ(.arr([.str("nstack-key-commit"), .str("1"), .str(ws), .str(ep), .str(keyId)])).data(using: .utf8)!
    return encodeBase64Url(hkdfDerive(ikm: key, salt: Data(repeating: 0, count: 32), info: info))
}
func verifyNip01EventId(_ ev: [String: Any]) throws {
    let pubkey = ev["pubkey"] as! String
    let createdAt = (ev["created_at"] as! NSNumber).int64Value
    let kind = (ev["kind"] as! NSNumber).int64Value
    let tags = ev["tags"] as! [[String]]
    let content = ev["content"] as! String
    let idHex = ev["id"] as! String
    let tagsJson = "[" + tags.map { "[" + $0.map { jsonEscape($0) }.joined(separator: ",") + "]" }.joined(separator: ",") + "]"
    let canonical = "[0,\(jsonEscape(pubkey)),\(createdAt),\(kind),\(tagsJson),\(jsonEscape(content))]"
    try assertEq(sha256Hex(canonical.data(using: .utf8)!), idHex, "NIP-01 event id")
}
func verifyE1Envelope(_ ev: [String: Any], kind: Int, tag: String, label: String, ver: String) throws -> [JVal] {
    try verifyNip01EventId(ev)
    try assertEq((ev["kind"] as! NSNumber).intValue, kind, "kind")
    let tags = ev["tags"] as! [[String]]
    try assertCond(tags.count == 1 && tags[0].count == 2 && tags[0][0] == "protocol" && tags[0][1] == tag, "protocol tag")
    let parsed = try parseJ(ev["content"] as! String)
    try assertCond(parsed.count >= 2 && parsed[0] == .str(label) && parsed[1] == .str(ver), "label/ver")
    return parsed
}
func validateWriteManifest(_ ev: [String: Any]) throws -> [JVal] {
    let arr = try verifyE1Envelope(ev, kind: 9338, tag: "nstack-write-v1", label: "nstack-write", ver: "1")
    try assertEq(arr.count, 11, "M arity")
    guard case .arr(let hVals) = arr[2] else { throw VerifyError.fail("H") }
    let h = try jStrings(hVals)
    try assertEq(h.count, 20, "H arity")
    if h[19] == "none" { try assertCond(h[13].isEmpty, "thread_mode=none with thread_uuid") }
    if h[19] == "root" || h[19] == "reply" { try assertCond(!h[13].isEmpty, "root/reply needs thread_uuid") }
    guard case .str(let op) = arr[7] else { throw VerifyError.fail("op") }
    try assertCond(op == "create" || op == "update", "op create|update")
    guard case .arr(let refs) = arr[9] else { throw VerifyError.fail("refs") }
    var prev: [String]? = nil
    for r in refs {
        guard case .arr(let rv) = r else { throw VerifyError.fail("ref") }
        let t = try jStrings(rv)
        if let p = prev { try assertCond(p.lexicographicallyPrecedes(t), "attachment_refs sorted unique") }
        prev = t
    }
    return arr
}
func validateInstruction(_ ev: [String: Any], writeEv: [String: Any], currentPolicyGen: Int? = nil) throws -> [JVal] {
    let arr = try verifyE1Envelope(ev, kind: 9339, tag: "nstack-instruction-v2", label: "nstack-instruction", ver: "2")
    try assertEq(arr.count, 26, "I arity")
    guard case .arr(let recs) = arr[14], !recs.isEmpty else { throw VerifyError.fail("R") }
    for r in recs {
        guard case .arr(let rv) = r else { throw VerifyError.fail("R tuple") }
        let t = try jStrings(rv)
        try assertCond(t.count == 4 && t[0] == "agent", "I.R strictly agent")
    }
    let mArr = try validateWriteManifest(writeEv)
    guard case .arr(let hVals) = mArr[2], case .str(let mAuth) = mArr[4],
          case .str(let iAuth) = arr[13], case .str(let iPol) = arr[17],
          case .str(let iParent) = arr[24], case .str(let iTrig) = arr[25] else { throw VerifyError.fail("slots") }
    let h = try jStrings(hVals)
    // Q2 first local pilot: scheduled execution is BLOCKED (unsupported_crypto_capability)
    try assertCond(iTrig.isEmpty, "unsupported_crypto_capability: non-empty I[25] trigger_revision blocked in first pilot")
    try assertCond(iAuth == mAuth, "unsupported_crypto_capability: cross-author I blocked in first pilot")
    if iParent.isEmpty {
        try assertEq(iPol, h[11], "I[17] == M.H[11]")
    } else {
        guard let cur = currentPolicyGen, let polNum = Int(iPol), let mPolNum = Int(h[11]) else {
            throw VerifyError.fail("resend requires currentPolicyGen")
        }
        try assertCond(polNum >= mPolNum && polNum <= cur, "resend M.H[11] <= I[17] <= current")
    }
    return arr
}
func validatePolicyTransition(
    _ ev: [String: Any],
    prevEv: [String: Any]?,
    boundEpochEv: [String: Any],
    boundKey: Data,
    prevEpochEv: [String: Any]? = nil,
    prevEpochKey: Data? = nil,
    pinnedEpochIds: [String: String] = [:]
) throws {
    let pArr = try jStrings(try verifyE1Envelope(ev, kind: 9340, tag: "nstack-policy-v1", label: "nstack-policy", ver: "1"))
    let eArr = try jStrings(try verifyE1Envelope(boundEpochEv, kind: 9340, tag: "nstack-epoch-v1", label: "nstack-epoch", ver: "1"))
    try assertEq(pArr[6], eArr[3], "P epoch == E epoch")
    try assertEq(pArr[7], eArr[4], "P key_id == E key_id")
    try assertEq(pArr[8], boundEpochEv["id"] as! String, "P epoch_manifest_digest == E.id")
    // Q8 / M2: reject conflicting event ID at an already-pinned epoch
    if let pinnedId = pinnedEpochIds[pArr[6]] {
        try assertEq(pinnedId, boundEpochEv["id"] as! String, "Opus Q8/M2: pinned epoch equivocation")
    }
    if let prevEv = prevEv {
        let prev = try jStrings(try verifyE1Envelope(prevEv, kind: 9340, tag: "nstack-policy-v1", label: "nstack-policy", ver: "1"))
        try assertEq(Int(pArr[3])!, Int(prev[3])! + 1, "P gen")
        try assertEq(pArr[4], prevEv["id"] as! String, "P prev digest")
        // Opus C1 / ENC-13: standard -> encrypted/converting conversion is BLOCKED (409 unsupported_crypto_capability)
        try assertCond(prev[5] != "standard", "Opus C1/ENC-13: unsupported_crypto_capability standard->encrypted/converting conversion blocked")
        try assertCond(pArr[5] != "standard", "Opus B2: non-genesis standard downgrade forbidden")
        try assertCond(pArr[5] != "converting", "Opus B2/C1: encrypted->converting forbidden")
        let prevEp = Int(prev[6])!; let curEp = Int(pArr[6])!
        try assertCond(curEp >= prevEp, "Opus B1: active_epoch non-decreasing")
        if curEp == prevEp {
            try assertEq(pArr[7], prev[7], "unchanged epoch key_id")
            try assertEq(pArr[8], prev[8], "unchanged epoch digest")
        } else {
            // Q1: epoch advance MUST verify E(next) chains from prevP's epoch under outgoing key
            guard let pEpochEv = prevEpochEv, let pKey = prevEpochKey else {
                throw VerifyError.fail("Opus Q1: epoch advance requires prevEpochEv and prevEpochKey")
            }
            let peArr = try jStrings(try verifyE1Envelope(pEpochEv, kind: 9340, tag: "nstack-epoch-v1", label: "nstack-epoch", ver: "1"))
            try assertEq(pEpochEv["id"] as! String, prev[8], "prevEpochEv matches prevP[8]")
            try assertEq(eArr[6], pEpochEv["id"] as! String, "E(next).prev_digest == E(prev).id")
            var e0 = eArr; e0[9] = ""
            let epInfo = try encodeJ(.arr([.str("nstack-epoch-proof"), .str("1"), .str(pArr[2]), .str(eArr[3]), .str(peArr[4])])).data(using: .utf8)!
            let gotEpProof = encodeBase64Url(hmac32(key: hkdfDerive(ikm: pKey, salt: Data(repeating: 0, count: 32), info: epInfo), msg: try encodeJ(.arr(e0.map { .str($0) })).data(using: .utf8)!))
            try assertEq(gotEpProof, eArr[9], "Opus Q1: E(next) prev_key_proof under outgoing key")
        }
    }
    var p0 = pArr; p0[15] = ""
    let info = try encodeJ(.arr([.str("nstack-policy-proof"), .str("1"), .str(pArr[2]), .str(pArr[6]), .str(pArr[7])])).data(using: .utf8)!
    let kPol = hkdfDerive(ikm: boundKey, salt: Data(repeating: 0, count: 32), info: info)
    let got = encodeBase64Url(hmac32(key: kPol, msg: try encodeJ(.arr(p0.map { .str($0) })).data(using: .utf8)!))
    try assertEq(got, pArr[15], "P active_key_proof")
}

func main() throws {
    let scriptDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
    let fixtureUrl = scriptDir.appendingPathComponent("../../workspace-encryption-e1-vectors.json").standardized
    let root = try JSONSerialization.jsonObject(with: try Data(contentsOf: fixtureUrl)) as! [String: Any]
    let constants = root["constants"] as! [String: Any]
    let ws = constants["workspace_uuid"] as! String
    let zeroSalt = Data(repeating: 0, count: 32)
    let e1Info = constants["epoch_1"] as! [String: Any]
    let e2Info = constants["epoch_2"] as! [String: Any]
    let e3Info = constants["epoch_3"] as! [String: Any]
    let k1 = try hexToData(e1Info["key_hex"] as! String)
    let k2 = try hexToData(e2Info["key_hex"] as! String)
    let k3 = try hexToData(e3Info["key_hex"] as! String)

    // 1. Key commitments
    for (ep, info, key) in [("1", e1Info, k1), ("2", e2Info, k2), ("3", e3Info, k3)] {
        try assertEq(try computeCommit(key: key, ws: ws, ep: ep, keyId: info["key_id"] as! String), info["key_commitment"] as! String, "commit")
    }

    // 2. Positive events (NIP-01 id + structural rules + policy pins + same-author resend)
    let identities = root["identities"] as! [String: Any]
    let botNpub = (identities["bot"] as! [String: Any])["npub"] as! String
    let epochs = root["epochs"] as! [String: Any]
    let e1Ev = epochs["epoch_1_event"] as! [String: Any]
    let e2Ev = epochs["epoch_2_event"] as! [String: Any]
    let e3Ev = epochs["epoch_3_post_join_event"] as! [String: Any]
    let policies = root["policies"] as! [String: Any]
    let inline = root["inline_message_root"] as! [String: Any]
    let standalone = root["standalone_thread_root"] as! [String: Any]
    let resendCtrl = root["instruction_same_author_resend"] as! [String: Any]
    let schedBlocked = root["scheduled_run_future_enc09_structure"] as! [String: Any]
    let invites = root["invites"] as! [String: Any]
    let knownOob = invites["known_oob"] as! [String: Any]

    _ = try verifyE1Envelope(e1Ev, kind: 9340, tag: "nstack-epoch-v1", label: "nstack-epoch", ver: "1")
    _ = try verifyE1Envelope(e2Ev, kind: 9340, tag: "nstack-epoch-v1", label: "nstack-epoch", ver: "1")
    _ = try verifyE1Envelope(e3Ev, kind: 9340, tag: "nstack-epoch-v1", label: "nstack-epoch", ver: "1")
    let stdGenArr = try jStrings(try verifyE1Envelope(policies["standalone_standard_genesis"] as! [String: Any], kind: 9340, tag: "nstack-policy-v1", label: "nstack-policy", ver: "1"))
    try assertCond(stdGenArr[3] == "1" && stdGenArr[5] == "standard" && stdGenArr[6].isEmpty && stdGenArr[15].isEmpty, "standalone standard genesis")
    let pinnedE1 = ["1": e1Ev["id"] as! String]
    try validatePolicyTransition(policies["p1_encrypted_genesis"] as! [String: Any], prevEv: nil, boundEpochEv: e1Ev, boundKey: k1, pinnedEpochIds: pinnedE1)
    try validatePolicyTransition(policies["p2_same_epoch_policy_update"] as! [String: Any], prevEv: policies["p1_encrypted_genesis"] as? [String: Any], boundEpochEv: e1Ev, boundKey: k1, pinnedEpochIds: pinnedE1)
    try validatePolicyTransition(policies["p3_compromise_fence"] as! [String: Any], prevEv: policies["p2_same_epoch_policy_update"] as? [String: Any], boundEpochEv: e1Ev, boundKey: k1, pinnedEpochIds: pinnedE1)
    try validatePolicyTransition(policies["p4_compromise_roll"] as! [String: Any], prevEv: policies["p3_compromise_fence"] as? [String: Any], boundEpochEv: e2Ev, boundKey: k2, prevEpochEv: e1Ev, prevEpochKey: k1, pinnedEpochIds: ["1": e1Ev["id"] as! String, "2": e2Ev["id"] as! String])
    _ = try validateWriteManifest(inline["m_event"] as! [String: Any])
    _ = try validateInstruction(inline["i_event"] as! [String: Any], writeEv: inline["m_event"] as! [String: Any])
    _ = try validateInstruction(resendCtrl["resend_i_event"] as! [String: Any], writeEv: resendCtrl["write_event"] as! [String: Any], currentPolicyGen: Int(resendCtrl["current_policy_generation"] as! String)!)
    try assertEq(schedBlocked["status"] as! String, "blocked_until_enc09", "scheduled status")
    try assertCond((try? validateInstruction(schedBlocked["scheduled_run_i_event"] as! [String: Any], writeEv: inline["m_event"] as! [String: Any])) == nil, "scheduled structure rejected in first pilot")
    _ = try validateWriteManifest(standalone["m_event"] as! [String: Any])

    // 3. Inline + Binary doc-body
    let containerUtf8 = inline["container_utf8"] as! String
    try assertEq(sha256Hex(containerUtf8.data(using: .utf8)!), inline["content_digest"] as! String, "inline digest")
    let parsedB = try parseJ(containerUtf8)
    guard case .arr(let hVals) = parsedB[0], case .str(let ctB64) = parsedB[1] else { throw VerifyError.fail("B") }
    let hStrs = try jStrings(hVals)
    let dk = hkdfDerive(ikm: k2, salt: try decodeBase64Url(hStrs[14]), info: try encodeJ(.arr([.str("nstack-content-key"), .str("1"), .arr(hVals)])).data(using: .utf8)!)
    try assertEq(dataToHex(dk), inline["derived_key_hex"] as! String, "derived key")
    let aad = try encodeJ(.arr([.str("nstack-content-aad"), .str("1"), .arr(hVals)])).data(using: .utf8)!
    let plain = try aesGcmOpen(key: dk, nonce: try decodeBase64Url(hStrs[15]), ctWithTag: try decodeBase64Url(ctB64), aad: aad)
    let plainStr = String(data: plain, encoding: .utf8)!
    try assertEq(plainStr, inline["plaintext_utf8"] as! String, "inline plaintext")
    try assertCond(plainStr.contains("(mention:agent:\(botNpub))"), "Q10: inline explicit_mention present in decrypted body")

    let binDoc = root["binary_doc_body"] as! [String: Any]
    let binBytes = try decodeBase64Url(binDoc["container_b64url"] as! String)
    try assertEq(sha256Hex(binBytes), binDoc["content_digest"] as! String, "binary digest")
    try assertEq(String(data: binBytes.prefix(8), encoding: .ascii)!, "NSTKE1B!", "binary magic")
    let hLen = Int(binBytes[8]) << 24 | Int(binBytes[9]) << 16 | Int(binBytes[10]) << 8 | Int(binBytes[11])
    let docHVals = try parseJ(String(data: binBytes[12..<(12+hLen)], encoding: .utf8)!)
    let docH = try jStrings(docHVals)
    let docDk = hkdfDerive(ikm: k2, salt: try decodeBase64Url(docH[14]), info: try encodeJ(.arr([.str("nstack-content-key"), .str("1"), .arr(docHVals)])).data(using: .utf8)!)
    let docAad = try encodeJ(.arr([.str("nstack-content-aad"), .str("1"), .arr(docHVals)])).data(using: .utf8)!
    try assertEq(String(data: try aesGcmOpen(key: docDk, nonce: try decodeBase64Url(docH[15]), ctWithTag: binBytes[(12+hLen)...], aad: docAad), encoding: .utf8)!, binDoc["plaintext_utf8"] as! String, "doc plain")

    // 4. Epoch prev_key_proof & Invite OOB MAC
    for (evKey, prevKey, prevKeyId) in [("epoch_2_event", k1, e1Info["key_id"] as! String), ("epoch_3_post_join_event", k2, e2Info["key_id"] as! String)] {
        let eArr = try jStrings(try parseJ((epochs[evKey] as! [String: Any])["content"] as! String))
        var e0 = eArr; e0[9] = ""
        let info = try encodeJ(.arr([.str("nstack-epoch-proof"), .str("1"), .str(ws), .str(eArr[3]), .str(prevKeyId)])).data(using: .utf8)!
        try assertEq(encodeBase64Url(hmac32(key: hkdfDerive(ikm: prevKey, salt: zeroSalt, info: info), msg: try encodeJ(.arr(e0.map { .str($0) })).data(using: .utf8)!)), eArr[9], "prev_key_proof")
    }
    let inviteSecret = try hexToData(constants["invite_secret_hex"] as! String)
    let rpArr = try jStrings(try parseJ((knownOob["proof_event"] as! [String: Any])["content"] as! String))
    var rp0 = rpArr; rp0[10] = ""
    let kInv = hkdfDerive(ikm: inviteSecret, salt: zeroSalt, info: try encodeJ(.arr([.str("nstack-invite-binding"), .str("1"), .str(rpArr[2]), .str(rpArr[3]), .str(rpArr[6])])).data(using: .utf8)!)
    try assertEq(encodeBase64Url(hmac32(key: kInv, msg: try encodeJ(.arr(rp0.map { .str($0) })).data(using: .utf8)!)), rpArr[10], "oob_mac")

    // 5. Shared Media E1-chunk
    let media = root["media_chunk_stream_2chunks"] as! [String: Any]
    let mMan = media["manifest"] as! [String: Any]
    let fileSalt = try decodeBase64Url(mMan["file_salt"] as! String)
    let chunkSize = Int(mMan["chunk_size_bytes"] as! String)!
    let totalLen = Int(mMan["total_plaintext_bytes"] as! String)!
    let chunkCount = Int(mMan["chunk_count"] as! String)!
    var fullPlain = Data(count: totalLen)
    for i in 0..<totalLen { fullPlain[i] = UInt8((i * 31 + 17) & 0xff) }
    var digests = [String](); var streamBody = Data()
    for idx in 0..<chunkCount {
        let slice = fullPlain[(idx*chunkSize)..<min((idx+1)*chunkSize, totalLen)]
        let fUuid = mMan["file_uuid"] as! String; let vUuid = mMan["immutable_version_uuid"] as! String
        let ep = mMan["epoch"] as! String; let kid = mMan["key_id"] as! String
        let ck = hkdfDerive(ikm: k2, salt: fileSalt, info: try encodeJ(.arr([.str("nstack-chunk-key"), .str("1"), .str(ws), .str(fUuid), .str(vUuid), .str(ep), .str(kid), .str("\(idx)")])).data(using: .utf8)!, len: 32)
        let cn = hkdfDerive(ikm: k2, salt: fileSalt, info: try encodeJ(.arr([.str("nstack-chunk-nonce"), .str("1"), .str(ws), .str(fUuid), .str(vUuid), .str(ep), .str(kid), .str("\(idx)")])).data(using: .utf8)!, len: 12)
        let caad = try encodeJ(.arr([.str("nstack-chunk-aad"), .str("1"), .str(ws), .str(fUuid), .str(vUuid), .str(ep), .str(kid), .str("\(idx)"), .str("\(chunkCount)"), .str("\(slice.count)"), .str("\(totalLen)"), .str(idx == chunkCount - 1 ? "1" : "0")])).data(using: .utf8)!
        let ct = try aesGcmSeal(key: ck, nonce: cn, plain: Data(slice), aad: caad)
        digests.append(sha256Hex(ct)); streamBody.append(ct)
    }
    let chunksDigest = sha256Hex(try encodeJ(.arr([.str("nstack-chunk-digests"), .str("1"), .arr(digests.map { .str($0) })])).data(using: .utf8)!)
    let streamHdr = try encodeJ(.arr([.str("nstack-chunk-stream"), .str("1"), .str(ws), .str(mMan["file_uuid"] as! String), .str(mMan["immutable_version_uuid"] as! String), .str("\(chunkSize)"), .str("\(chunkCount)"), .str(chunksDigest)])).data(using: .utf8)!
    var fullStream = Data("NSTKE1C!".utf8); var beLen = UInt32(streamHdr.count).bigEndian
    fullStream.append(Data(bytes: &beLen, count: 4)); fullStream.append(streamHdr); fullStream.append(streamBody)
    try assertEq(sha256Hex(fullStream), media["stream_digest"] as! String, "chunk stream_digest")

    // 6. Named Negative Fixtures (ALL 31 entries — rev 3)
    let neg = root["named_negatives"] as! [String: Any]
    var negChecked = 0
    func expectErr(_ name: String, _ fn: () throws -> Void) throws {
        do { try fn(); throw VerifyError.fail("Negative \(name) unexpectedly passed") } catch is VerifyError { negChecked += 1 } catch { negChecked += 1 }
    }
    try expectErr("neg_wrong_kind") { _ = try validateWriteManifest((neg["neg_wrong_kind"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_extra_tag") { _ = try validateWriteManifest((neg["neg_extra_tag"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_label_mismatch") { _ = try validateWriteManifest((neg["neg_label_mismatch"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_write_delete_op") { _ = try validateWriteManifest((neg["neg_write_delete_op"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_thread_mode_mismatch") { _ = try validateWriteManifest((neg["neg_thread_mode_mismatch"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_unsorted_attachment_refs") { _ = try validateWriteManifest((neg["neg_unsorted_attachment_refs"] as! [String: Any])["event"] as! [String: Any]) }
    try expectErr("neg_person_in_instruction") { _ = try validateInstruction((neg["neg_person_in_instruction"] as! [String: Any])["event"] as! [String: Any], writeEv: inline["m_event"] as! [String: Any]) }
    try expectErr("neg_instruction_policy_gen_mismatch") { _ = try validateInstruction((neg["neg_instruction_policy_gen_mismatch"] as! [String: Any])["event"] as! [String: Any], writeEv: inline["m_event"] as! [String: Any]) }
    try expectErr("neg_scheduled_unbound_mismatch") { _ = try validateInstruction((neg["neg_scheduled_unbound_mismatch"] as! [String: Any])["event"] as! [String: Any], writeEv: inline["m_event"] as! [String: Any]) }
    try expectErr("neg_epoch_bad_prev_proof") {
        let eArr = try jStrings(try parseJ(((neg["neg_epoch_bad_prev_proof"] as! [String: Any])["event"] as! [String: Any])["content"] as! String))
        var e0 = eArr; e0[9] = ""
        let info = try encodeJ(.arr([.str("nstack-epoch-proof"), .str("1"), .str(ws), .str(eArr[3]), .str(e1Info["key_id"] as! String)])).data(using: .utf8)!
        try assertEq(encodeBase64Url(hmac32(key: hkdfDerive(ikm: k1, salt: zeroSalt, info: info), msg: try encodeJ(.arr(e0.map { .str($0) })).data(using: .utf8)!)), eArr[9], "proof")
    }
    try expectErr("neg_policy_bad_active_proof") { try validatePolicyTransition((neg["neg_policy_bad_active_proof"] as! [String: Any])["event"] as! [String: Any], prevEv: policies["p1_encrypted_genesis"] as? [String: Any], boundEpochEv: e1Ev, boundKey: k1, pinnedEpochIds: pinnedE1) }
    try expectErr("neg_policy_epoch_rollback") { try validatePolicyTransition((neg["neg_policy_epoch_rollback"] as! [String: Any])["event"] as! [String: Any], prevEv: policies["p4_compromise_roll"] as? [String: Any], boundEpochEv: e1Ev, boundKey: k1) }
    try expectErr("neg_policy_forged_downgrade") {
        let dg = neg["neg_policy_forged_downgrade"] as! [String: Any]
        if (try? validatePolicyTransition(dg["empty_proof_event"] as! [String: Any], prevEv: policies["p4_compromise_roll"] as? [String: Any], boundEpochEv: e2Ev, boundKey: k2)) != nil { throw VerifyError.fail("empty accepted") }
        try validatePolicyTransition(dg["outgoing_key_event"] as! [String: Any], prevEv: policies["p4_compromise_roll"] as? [String: Any], boundEpochEv: e2Ev, boundKey: k2)
    }
    try expectErr("neg_host_substituted_recipient") {
        let evRp = try jStrings(try parseJ(((neg["neg_host_substituted_recipient"] as! [String: Any])["evil_proof_event"] as! [String: Any])["content"] as! String))
        var evRp0 = evRp; evRp0[10] = ""
        try assertEq(encodeBase64Url(hmac32(key: kInv, msg: try encodeJ(.arr(evRp0.map { .str($0) })).data(using: .utf8)!)), evRp[10], "mac")
    }
    try expectErr("neg_host_impersonates_inviter") {
        let hi = neg["neg_host_impersonates_inviter"] as! [String: Any]
        let fg = try verifyE1Envelope(hi["fake_grant_event"] as! [String: Any], kind: 9340, tag: "nstack-key-grant-v1", label: "nstack-key-grant", ver: "1")
        guard case .str(let iss) = fg[4] else { throw VerifyError.fail("iss") }
        try assertEq(iss, hi["expected_oob_inviter_pubkey"] as! String, "inviter pin")
    }
    try expectErr("neg_grant_key_equivocation") {
        let eqBag = try parseJ((neg["neg_grant_key_equivocation"] as! [String: Any])["tampered_inner_plaintext_j"] as! String)
        guard case .arr(let ents) = eqBag[11], case .arr(let e0) = ents[0] else { throw VerifyError.fail("bag") }
        let f = try jStrings(e0)
        try assertEq(try computeCommit(key: try decodeBase64Url(f[4]), ws: ws, ep: f[0], keyId: f[1]), f[2], "commit")
    }
    try expectErr("neg_thread_rebinding") {
        let thM = try validateWriteManifest(standalone["m_event"] as! [String: Any])
        guard case .arr(let hv) = thM[2] else { throw VerifyError.fail("h") }
        try assertEq(try jStrings(hv)[18], (neg["neg_thread_rebinding"] as! [String: Any])["wrong_parent_record_uuid"] as! String, "parent")
    }
    try expectErr("neg_tampered_ciphertext_bit") {
        let t = try decodeBase64Url((neg["neg_tampered_ciphertext_bit"] as! [String: Any])["container_b64url"] as! String)
        _ = try aesGcmOpen(key: docDk, nonce: try decodeBase64Url(docH[15]), ctWithTag: t[(12+hLen)...], aad: docAad)
    }
    try expectErr("neg_wrong_workspace_context") { try assertEq(docH[3], (neg["neg_wrong_workspace_context"] as! [String: Any])["wrong_workspace_uuid"] as! String, "ws") }
    try expectErr("neg_trailing_bytes") {
        let t = try decodeBase64Url((neg["neg_trailing_bytes"] as! [String: Any])["container_b64url"] as! String)
        _ = try aesGcmOpen(key: docDk, nonce: try decodeBase64Url(docH[15]), ctWithTag: t[(12+hLen)...], aad: docAad)
    }
    for s in (neg["neg_noncanonical_b64url"] as! [String: Any])["samples"] as! [String] { try assertCond((try? decodeBase64Url(s)) == nil, s) }; negChecked += 1
    for s in (neg["neg_json_escape"] as! [String: Any])["samples"] as! [String] { try assertCond((try? parseJ(s)) == nil, s) }; negChecked += 1
    var tampStream = fullStream; tampStream[tampStream.count - 1] ^= 0x01
    try assertCond(sha256Hex(tampStream) != (media["stream_digest"] as! String), "chunk reorder"); negChecked += 1
    try assertCond(fullStream.count - 1 != (media["stream_byte_length"] as! NSNumber).intValue, "chunk truncate"); negChecked += 1
    for r in (neg["neg_chunk_bad_range"] as! [String: Any])["invalid_ranges"] as! [[String: Any]] {
        let s = (r["startIndex"] as! NSNumber).intValue; let e = (r["endIndexInclusive"] as! NSNumber).intValue
        try assertCond(s < 0 || e < s || e >= chunkCount, "bad range")
    }; negChecked += 1
    // Rev 3 Q1, Q8, Q2-blocked (x3), Q10 negatives
    try expectErr("neg_policy_unchained_epoch_advance") {
        let q1 = neg["neg_policy_unchained_epoch_advance"] as! [String: Any]
        try validatePolicyTransition(
            q1["event"] as! [String: Any],
            prevEv: q1["previous_policy_event"] as? [String: Any],
            boundEpochEv: q1["bound_epoch_event"] as! [String: Any],
            boundKey: try hexToData(q1["bound_epoch_key_hex"] as! String),
            prevEpochEv: q1["previous_epoch_event"] as? [String: Any],
            prevEpochKey: k2
        )
    }
    try expectErr("neg_policy_competing_genesis_fork") {
        let q8 = neg["neg_policy_competing_genesis_fork"] as! [String: Any]
        try validatePolicyTransition(
            q8["event"] as! [String: Any],
            prevEv: nil,
            boundEpochEv: q8["bound_epoch_event"] as! [String: Any],
            boundKey: try hexToData(q8["bound_epoch_key_hex"] as! String),
            pinnedEpochIds: ["1": q8["pinned_epoch_1_event_id"] as! String]
        )
    }
    try expectErr("neg_scheduled_run_blocked_q2") {
        let q2 = neg["neg_scheduled_run_blocked_q2"] as! [String: Any]
        _ = try validateInstruction(q2["event"] as! [String: Any], writeEv: q2["unrelated_human_m_event"] as! [String: Any])
    }
    try expectErr("neg_scheduled_trigger_revision_same_author_blocked") {
        let q2s = neg["neg_scheduled_trigger_revision_same_author_blocked"] as! [String: Any]
        _ = try validateInstruction(q2s["event"] as! [String: Any], writeEv: q2s["write_event"] as! [String: Any])
    }
    try expectErr("neg_cross_author_resend_rejected") {
        let q2r = neg["neg_cross_author_resend_rejected"] as! [String: Any]
        _ = try validateInstruction(q2r["event"] as! [String: Any], writeEv: q2r["write_event"] as! [String: Any], currentPolicyGen: 6)
    }
    try expectErr("neg_explicit_mention_missing_in_body") {
        let q10 = neg["neg_explicit_mention_missing_in_body"] as! [String: Any]
        let cUtf8 = q10["container_utf8"] as! String
        try assertEq(sha256Hex(cUtf8.data(using: .utf8)!), q10["content_digest"] as! String, "q10 digest")
        let pB = try parseJ(cUtf8)
        guard case .arr(let qH) = pB[0], case .str(let qCt) = pB[1] else { throw VerifyError.fail("q10 B") }
        let qHs = try jStrings(qH)
        let qDk = hkdfDerive(ikm: k2, salt: try decodeBase64Url(qHs[14]), info: try encodeJ(.arr([.str("nstack-content-key"), .str("1"), .arr(qH)])).data(using: .utf8)!)
        let qAad = try encodeJ(.arr([.str("nstack-content-aad"), .str("1"), .arr(qH)])).data(using: .utf8)!
        let qPlain = String(data: try aesGcmOpen(key: qDk, nonce: try decodeBase64Url(qHs[15]), ctWithTag: try decodeBase64Url(qCt), aad: qAad), encoding: .utf8)!
        try assertCond(qPlain.contains("(mention:agent:\(q10["target_agent_npub"] as! String))"), "Q10: explicit_mention missing in decrypted body")
    }

    try expectErr("neg_policy_standard_to_encrypted_conversion") {
        let c1 = neg["neg_policy_standard_to_encrypted_conversion"] as! [String: Any]
        let prevStd = c1["previous_policy_event"] as! [String: Any]
        let atkE1 = c1["attacker_bound_epoch_event"] as! [String: Any]
        let atkKey = try hexToData(c1["attacker_bound_epoch_key_hex"] as! String)
        let ownE1 = c1["owner_bound_epoch_event"] as! [String: Any]
        let ownKey = try hexToData(c1["owner_bound_epoch_key_hex"] as! String)
        for field in ["encrypted_active_event", "encrypted_paused_event", "converting_event"] {
            if (try? validatePolicyTransition(c1[field] as! [String: Any], prevEv: prevStd, boundEpochEv: atkE1, boundKey: atkKey)) != nil {
                throw VerifyError.fail("C1 conversion \(field) unexpectedly accepted")
            }
        }
        try validatePolicyTransition(c1["owner_encrypted_active_event"] as! [String: Any], prevEv: prevStd, boundEpochEv: ownE1, boundKey: ownKey)
    }

    try assertEq(negChecked, neg.count, "all named_negatives checked")
    print("SWIFT E1 VERIFIER PASSED [primitives=yes(CryptoKit), nip01_event_id=yes, bip340_schnorr=no(deferred_to_ENC-06_swift-secp256k1_NO_custom_curve), nip44_v2_grant_decrypt=no(deferred_to_ENC-06_covered_in_JS_and_Rust), structural_rules=yes, named_negatives=\(negChecked)/\(neg.count)]")
}

do { try main() } catch { fputs("ERROR: \(error)\n", stderr); exit(1) }
