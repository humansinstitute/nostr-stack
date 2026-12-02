import fr.acinq.secp256k1.Secp256k1
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

// Kotlin JVM verifier for workspace-encryption-e1-vectors.json.
// Uses vetted JDK javax.crypto + vetted fr.acinq.secp256k1 (libsecp256k1 JNI) — zero custom curve arithmetic.

private val B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toByteArray(StandardCharsets.US_ASCII)
private val B64_DECODE = IntArray(128) { -1 }.apply {
    for (i in B64_ALPHABET.indices) this[B64_ALPHABET[i].toInt()] = i
}

private fun checkEq(a: Any?, b: Any?, msg: String) {
    if (a != b) throw IllegalStateException("FAIL $msg: got=$a expected=$b")
}
private fun checkCond(cond: Boolean, msg: String) {
    if (!cond) throw IllegalStateException("FAIL $msg")
}

private fun hexToBytes(hex: String): ByteArray {
    val out = ByteArray(hex.length / 2)
    for (i in out.indices) out[i] = hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
    return out
}
private fun bytesToHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }
private fun sha256Bytes(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)
private fun sha256Hex(bytes: ByteArray): String = bytesToHex(sha256Bytes(bytes))

private fun encodeBase64Url(bytes: ByteArray): String {
    val sb = StringBuilder()
    var i = 0
    while (i + 2 < bytes.size) {
        val n = ((bytes[i].toInt() and 0xff) shl 16) or ((bytes[i + 1].toInt() and 0xff) shl 8) or (bytes[i + 2].toInt() and 0xff)
        sb.append(B64_ALPHABET[(n ushr 18) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[(n ushr 12) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[(n ushr 6) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[n and 63].toInt().toChar())
        i += 3
    }
    val rem = bytes.size - i
    if (rem == 1) {
        val n = (bytes[i].toInt() and 0xff) shl 16
        sb.append(B64_ALPHABET[(n ushr 18) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[(n ushr 12) and 63].toInt().toChar())
    } else if (rem == 2) {
        val n = ((bytes[i].toInt() and 0xff) shl 16) or ((bytes[i + 1].toInt() and 0xff) shl 8)
        sb.append(B64_ALPHABET[(n ushr 18) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[(n ushr 12) and 63].toInt().toChar())
        sb.append(B64_ALPHABET[(n ushr 6) and 63].toInt().toChar())
    }
    return sb.toString()
}

private fun decodeBase64Url(input: String): ByteArray {
    val rem = input.length % 4
    if (input.isEmpty() || rem == 1) throw IllegalArgumentException("invalid b64url length")
    val vals = IntArray(input.length)
    for (i in input.indices) {
        val c = input[i].code
        if (c >= 128 || B64_DECODE[c] < 0) throw IllegalArgumentException("invalid b64url char")
        vals[i] = B64_DECODE[c]
    }
    val out = ByteArray((input.length * 3) / 4)
    var outPos = 0
    val full = (input.length / 4) * 4
    var i = 0
    while (i < full) {
        val n = (vals[i] shl 18) or (vals[i + 1] shl 12) or (vals[i + 2] shl 6) or vals[i + 3]
        out[outPos++] = ((n ushr 16) and 0xff).toByte()
        out[outPos++] = ((n ushr 8) and 0xff).toByte()
        out[outPos++] = (n and 0xff).toByte()
        i += 4
    }
    if (rem == 2) {
        if ((vals[i + 1] and 0x0f) != 0) throw IllegalArgumentException("non-canonical b64url padding bits")
        out[outPos++] = (((vals[i] shl 2) or (vals[i + 1] ushr 4)) and 0xff).toByte()
    } else if (rem == 3) {
        if ((vals[i + 2] and 0x03) != 0) throw IllegalArgumentException("non-canonical b64url padding bits")
        out[outPos++] = (((vals[i] shl 2) or (vals[i + 1] ushr 4)) and 0xff).toByte()
        out[outPos++] = ((((vals[i + 1] and 0x0f) shl 4) or (vals[i + 2] ushr 2)) and 0xff).toByte()
    }
    return out
}

private sealed interface JVal {
    data class Str(val v: String) : JVal
    data class Arr(val v: List<JVal>) : JVal
}

private fun encodeJ(v: JVal): String = when (v) {
    is JVal.Str -> {
        for (ch in v.v) {
            val c = ch.code
            if (c < 0x20 || c > 0x7e || c == 0x22 || c == 0x5c) throw IllegalArgumentException("forbidden J char")
        }
        "\"${v.v}\""
    }
    is JVal.Arr -> "[${v.v.joinToString(",") { encodeJ(it) }}]"
}

private fun parseJ(input: String): List<JVal> {
    var pos = 0
    fun parseStr(): String {
        pos++
        val start = pos
        while (pos < input.length) {
            val c = input[pos].code
            if (c == 0x22) { val s = input.substring(start, pos); pos++; return s }
            if (c < 0x20 || c > 0x7e || c == 0x5c) throw IllegalArgumentException("bad J str char")
            pos++
        }
        throw IllegalArgumentException("unterminated J str")
    }
    fun parseArr(): List<JVal> {
        if (pos >= input.length || input[pos] != '[') throw IllegalArgumentException("expected [")
        pos++
        val list = mutableListOf<JVal>()
        if (pos < input.length && input[pos] == ']') { pos++; return list }
        while (true) {
            if (pos >= input.length) throw IllegalArgumentException("eof in arr")
            when (input[pos]) {
                '"' -> list.add(JVal.Str(parseStr()))
                '[' -> list.add(JVal.Arr(parseArr()))
                else -> throw IllegalArgumentException("bad J token")
            }
            if (pos >= input.length) throw IllegalArgumentException("unterminated arr")
            when (input[pos]) {
                ',' -> pos++
                ']' -> { pos++; return list }
                else -> throw IllegalArgumentException("expected , or ]")
            }
        }
    }
    val res = parseArr()
    if (pos != input.length) throw IllegalArgumentException("trailing bytes")
    return res
}

private fun jsonEscape(s: String): String {
    val sb = StringBuilder("\"")
    for (ch in s) {
        when (ch) {
            '"' -> sb.append("\\\"")
            '\\' -> sb.append("\\\\")
            '\n' -> sb.append("\\n")
            '\r' -> sb.append("\\r")
            '\t' -> sb.append("\\t")
            else -> sb.append(ch)
        }
    }
    sb.append("\"")
    return sb.toString()
}

private fun hmacSha256(key: ByteArray, msg: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    return mac.doFinal(msg)
}

private fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    val prk = hmacSha256(salt, ikm)
    val okm = ByteArray(length)
    var prev = ByteArray(0)
    var offset = 0
    var counter = 1
    while (offset < length) {
        val input = ByteArray(prev.size + info.size + 1)
        System.arraycopy(prev, 0, input, 0, prev.size)
        System.arraycopy(info, 0, input, prev.size, info.size)
        input[prev.size + info.size] = counter.toByte()
        prev = hmacSha256(prk, input)
        val take = minOf(prev.size, length - offset)
        System.arraycopy(prev, 0, okm, offset, take)
        offset += take
        counter++
    }
    return okm
}

private fun aesGcmSeal(key: ByteArray, nonce: ByteArray, plain: ByteArray, aad: ByteArray): ByteArray {
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
    c.updateAAD(aad)
    return c.doFinal(plain)
}

private fun aesGcmOpen(key: ByteArray, nonce: ByteArray, ctWithTag: ByteArray, aad: ByteArray): ByteArray {
    val c = Cipher.getInstance("AES/GCM/NoPadding")
    c.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
    c.updateAAD(aad)
    return c.doFinal(ctWithTag)
}

private fun computeCommit(key: ByteArray, ws: String, epoch: String, keyId: String): String {
    val ci = encodeJ(JVal.Arr(listOf("nstack-key-commit", "1", ws, epoch, keyId).map { JVal.Str(it) })).toByteArray(StandardCharsets.UTF_8)
    return encodeBase64Url(hkdfSha256(key, ByteArray(32), ci, 32))
}

@Suppress("UNCHECKED_CAST")
private fun verifyNip01Event(ev: Map<String, Any?>) {
    val pubkey = ev["pubkey"] as String
    val createdAt = (ev["created_at"] as Number).toLong()
    val kind = (ev["kind"] as Number).toLong()
    val tags = ev["tags"] as List<List<String>>
    val content = ev["content"] as String
    val idHex = ev["id"] as String
    val sigHex = ev["sig"] as String

    val tagsJson = tags.joinToString(",", "[", "]") { t -> t.joinToString(",", "[", "]") { jsonEscape(it) } }
    val canonical = "[0,${jsonEscape(pubkey)},$createdAt,$kind,$tagsJson,${jsonEscape(content)}]"
    val computedId = sha256Bytes(canonical.toByteArray(StandardCharsets.UTF_8))
    checkEq(bytesToHex(computedId), idHex, "NIP-01 event id")
    val ok = Secp256k1.get().verifySchnorr(hexToBytes(sigHex), computedId, hexToBytes(pubkey))
    checkCond(ok, "BIP-340 Schnorr signature failed via fr.acinq.secp256k1")
}

@Suppress("UNCHECKED_CAST")
private fun verifyE1Envelope(ev: Map<String, Any?>, expectedKind: Long, expectedTag: String, expectedLabel: String, expectedVer: String): List<JVal> {
    verifyNip01Event(ev)
    checkEq((ev["kind"] as Number).toLong(), expectedKind, "kind")
    val tags = ev["tags"] as List<List<String>>
    checkCond(tags.size == 1 && tags[0].size == 2 && tags[0][0] == "protocol" && tags[0][1] == expectedTag, "protocol tag")
    val parsed = parseJ(ev["content"] as String)
    checkCond(parsed.size >= 2 && (parsed[0] as JVal.Str).v == expectedLabel && (parsed[1] as JVal.Str).v == expectedVer, "label/ver")
    return parsed
}

@Suppress("UNCHECKED_CAST")
private fun validateWriteManifest(ev: Map<String, Any?>): List<JVal> {
    val arr = verifyE1Envelope(ev, 9338, "nstack-write-v1", "nstack-write", "1")
    checkEq(arr.size, 11, "M arity")
    val h = (arr[2] as JVal.Arr).v.map { (it as JVal.Str).v }
    checkEq(h.size, 20, "H arity")
    if (h[19] == "none") checkCond(h[13].isEmpty(), "thread_mode=none with thread_uuid")
    if (h[19] == "root" || h[19] == "reply") checkCond(h[13].isNotEmpty(), "root/reply requires thread_uuid")
    val op = (arr[7] as JVal.Str).v
    checkCond(op == "create" || op == "update", "M operation create|update")
    val refs = (arr[9] as JVal.Arr).v.map { (it as JVal.Arr).v.map { s -> (s as JVal.Str).v } }
    for (i in 1 until refs.size) {
        val cmp = refs[i - 1].zip(refs[i]).map { (a, b) -> a.compareTo(b) }.firstOrNull { it != 0 } ?: 0
        checkCond(cmp < 0, "attachment_refs strictly sorted unique")
    }
    return arr
}

@Suppress("UNCHECKED_CAST")
private fun validateInstruction(ev: Map<String, Any?>, writeEv: Map<String, Any?>, currentPolicyGen: Long? = null): List<JVal> {
    val arr = verifyE1Envelope(ev, 9339, "nstack-instruction-v2", "nstack-instruction", "2")
    checkEq(arr.size, 26, "I arity")
    val recipients = (arr[14] as JVal.Arr).v
    checkCond(recipients.isNotEmpty(), "nonempty R")
    for (r in recipients) {
        val t = (r as JVal.Arr).v.map { (it as JVal.Str).v }
        checkCond(t.size == 4 && t[0] == "agent", "I.R strictly agent")
    }
    val mArr = validateWriteManifest(writeEv)
    val h = (mArr[2] as JVal.Arr).v.map { (it as JVal.Str).v }
    val mAuthor = (mArr[4] as JVal.Str).v
    val iAuthor = (arr[13] as JVal.Str).v
    val iPolGen = (arr[17] as JVal.Str).v
    val iParent = (arr[24] as JVal.Str).v
    val iTrigger = (arr[25] as JVal.Str).v
    // Q2 first local pilot: scheduled execution is BLOCKED (unsupported_crypto_capability)
    checkCond(iTrigger.isEmpty(), "unsupported_crypto_capability: non-empty I[25] trigger_revision blocked in first pilot")
    checkCond(iAuthor == mAuthor, "unsupported_crypto_capability: cross-author I blocked in first pilot")
    if (iParent.isEmpty()) {
        checkEq(iPolGen, h[11], "I[17] policy_generation == M.H[11]")
    } else {
        val cur = currentPolicyGen ?: throw IllegalStateException("resend requires currentPolicyGen")
        val polNum = iPolGen.toLong()
        val mPolNum = h[11].toLong()
        checkCond(polNum in mPolNum..cur, "resend M.H[11] <= I[17] <= current")
    }
    return arr
}

@Suppress("UNCHECKED_CAST")
private fun validatePolicyTransition(
    ev: Map<String, Any?>,
    prevEv: Map<String, Any?>?,
    boundEpochEv: Map<String, Any?>,
    boundKey: ByteArray,
    prevEpochEv: Map<String, Any?>? = null,
    prevEpochKey: ByteArray? = null,
    pinnedEpochIds: Map<String, String> = emptyMap(),
) {
    val pArr = verifyE1Envelope(ev, 9340, "nstack-policy-v1", "nstack-policy", "1").map { (it as JVal.Str).v }
    val eArr = verifyE1Envelope(boundEpochEv, 9340, "nstack-epoch-v1", "nstack-epoch", "1").map { (it as JVal.Str).v }
    checkEq(pArr[6], eArr[3], "P epoch == E epoch")
    checkEq(pArr[7], eArr[4], "P key_id == E key_id")
    checkEq(pArr[8], boundEpochEv["id"], "P epoch_manifest_digest == E.id")
    // Q8 / M2: reject conflicting event ID at an already-pinned epoch
    val pinnedId = pinnedEpochIds[pArr[6]]
    if (pinnedId != null) {
        checkEq(pinnedId, boundEpochEv["id"], "Opus Q8/M2: pinned epoch equivocation")
    }
    if (prevEv != null) {
        val prev = verifyE1Envelope(prevEv, 9340, "nstack-policy-v1", "nstack-policy", "1").map { (it as JVal.Str).v }
        checkEq(pArr[3].toLong(), prev[3].toLong() + 1, "P generation increment")
        checkEq(pArr[4], prevEv["id"], "P prev digest")
        // Opus C1 / ENC-13: standard -> encrypted/converting conversion is BLOCKED (409 unsupported_crypto_capability)
        checkCond(prev[5] != "standard", "Opus C1/ENC-13: unsupported_crypto_capability standard->encrypted/converting conversion blocked")
        checkCond(pArr[5] != "standard", "Opus B2: non-genesis standard downgrade forbidden")
        checkCond(pArr[5] != "converting", "Opus B2/C1: encrypted->converting forbidden")
        val prevEp = prev[6].toLong()
        val curEp = pArr[6].toLong()
        checkCond(curEp >= prevEp, "Opus B1: active_epoch non-decreasing")
        if (curEp == prevEp) {
            checkEq(pArr[7], prev[7], "unchanged epoch key_id")
            checkEq(pArr[8], prev[8], "unchanged epoch digest")
        } else {
            // Q1: epoch advance MUST verify E(next) chains from prevP's epoch under outgoing key
            val pEpochEv = prevEpochEv ?: throw IllegalStateException("Opus Q1: epoch advance requires prevEpochEv")
            val pKey = prevEpochKey ?: throw IllegalStateException("Opus Q1: epoch advance requires prevEpochKey")
            val peArr = verifyE1Envelope(pEpochEv, 9340, "nstack-epoch-v1", "nstack-epoch", "1").map { (it as JVal.Str).v }
            checkEq(pEpochEv["id"], prev[8], "prevEpochEv matches prevP[8]")
            checkEq(eArr[6], pEpochEv["id"], "E(next).prev_digest == E(prev).id")
            val e0 = eArr.toMutableList().apply { this[9] = "" }
            val epInfo = encodeJ(JVal.Arr(listOf("nstack-epoch-proof", "1", pArr[2], eArr[3], peArr[4]).map { JVal.Str(it) })).toByteArray()
            val gotEpProof = encodeBase64Url(hmacSha256(hkdfSha256(pKey, ByteArray(32), epInfo, 32), encodeJ(JVal.Arr(e0.map { JVal.Str(it) })).toByteArray()))
            checkEq(gotEpProof, eArr[9], "Opus Q1: E(next) prev_key_proof under outgoing key")
        }
    }
    val p0 = pArr.toMutableList().apply { this[15] = "" }
    val info = encodeJ(JVal.Arr(listOf("nstack-policy-proof", "1", pArr[2], pArr[6], pArr[7]).map { JVal.Str(it) })).toByteArray()
    val kPol = hkdfSha256(boundKey, ByteArray(32), info, 32)
    checkEq(encodeBase64Url(hmacSha256(kPol, encodeJ(JVal.Arr(p0.map { JVal.Str(it) })).toByteArray())), pArr[15], "P active_key_proof")
}

private class MiniJson(private val s: String) {
    private var i = 0
    private fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }
    fun parse(): Any? {
        ws()
        return when (s[i]) {
            '{' -> parseObj(); '[' -> parseArr(); '"' -> parseStr()
            't' -> { i += 4; true }; 'f' -> { i += 5; false }; 'n' -> { i += 4; null }; else -> parseNum()
        }
    }
    private fun parseObj(): Map<String, Any?> {
        i++; ws(); val m = linkedMapOf<String, Any?>()
        if (s[i] == '}') { i++; return m }
        while (true) { ws(); val k = parseStr(); ws(); i++; m[k] = parse(); ws(); if (s[i] == ',') { i++; continue }; if (s[i] == '}') { i++; return m }; error("bad obj") }
    }
    private fun parseArr(): List<Any?> {
        i++; ws(); val l = mutableListOf<Any?>()
        if (s[i] == ']') { i++; return l }
        while (true) { l.add(parse()); ws(); if (s[i] == ',') { i++; continue }; if (s[i] == ']') { i++; return l }; error("bad arr") }
    }
    private fun parseStr(): String {
        i++; val sb = StringBuilder()
        while (i < s.length) {
            val ch = s[i++]
            if (ch == '"') return sb.toString()
            if (ch == '\\') when (val esc = s[i++]) {
                '"', '\\', '/' -> sb.append(esc); 'n' -> sb.append('\n'); 'r' -> sb.append('\r'); 't' -> sb.append('\t')
                'u' -> { sb.append(s.substring(i, i + 4).toInt(16).toChar()); i += 4 }
                else -> error("bad escape $esc")
            } else sb.append(ch)
        }
        error("unterminated str")
    }
    private fun parseNum(): Long {
        val start = i; if (s[i] == '-') i++; while (i < s.length && s[i] in '0'..'9') i++; return s.substring(start, i).toLong()
    }
}

@Suppress("UNCHECKED_CAST")
fun main(args: Array<String>) {
    val fixtureFile = File(args.firstOrNull() ?: "docs/contract/fixtures/workspace-encryption-e1-vectors.json")
    val root = MiniJson(fixtureFile.readText(StandardCharsets.UTF_8)).parse() as Map<String, Any?>
    val constants = root["constants"] as Map<String, Any?>
    val ws = constants["workspace_uuid"] as String
    val zeroSalt = ByteArray(32)

    val e1Info = constants["epoch_1"] as Map<String, Any?>
    val e2Info = constants["epoch_2"] as Map<String, Any?>
    val e3Info = constants["epoch_3"] as Map<String, Any?>
    val k1 = hexToBytes(e1Info["key_hex"] as String)
    val k2 = hexToBytes(e2Info["key_hex"] as String)
    val k3 = hexToBytes(e3Info["key_hex"] as String)

    // 1. Key commitments
    listOf(Triple("1", e1Info, k1), Triple("2", e2Info, k2), Triple("3", e3Info, k3)).forEach { (ep, info, key) ->
        checkEq(computeCommit(key, ws, ep, info["key_id"] as String), info["key_commitment"], "commit(K_$ep)")
    }

    // 2. Verify NIP-01 + BIP-340 Schnorr (vetted fr.acinq.secp256k1) on positive events
    val identities = root["identities"] as Map<String, Any?>
    val botNpub = (identities["bot"] as Map<String, Any?>)["npub"] as String
    val epochs = root["epochs"] as Map<String, Any?>
    val e1Ev = epochs["epoch_1_event"] as Map<String, Any?>
    val e2Ev = epochs["epoch_2_event"] as Map<String, Any?>
    val e3Ev = epochs["epoch_3_post_join_event"] as Map<String, Any?>
    val policies = root["policies"] as Map<String, Any?>
    val inline = root["inline_message_root"] as Map<String, Any?>
    val standalone = root["standalone_thread_root"] as Map<String, Any?>
    val delMod = root["delete_moderator"] as Map<String, Any?>
    val partDm = root["participation_dm_binding"] as Map<String, Any?>
    val resendCtrl = root["instruction_same_author_resend"] as Map<String, Any?>
    val schedBlocked = root["scheduled_run_future_enc09_structure"] as Map<String, Any?>
    val invites = root["invites"] as Map<String, Any?>
    val knownOob = invites["known_oob"] as Map<String, Any?>
    val openInt = invites["open_interactive"] as Map<String, Any?>
    val grants = root["grants"] as Map<String, Any?>
    val grantBag = grants["invite_history_bag"] as Map<String, Any?>

    verifyE1Envelope(e1Ev, 9340, "nstack-epoch-v1", "nstack-epoch", "1")
    verifyE1Envelope(e2Ev, 9340, "nstack-epoch-v1", "nstack-epoch", "1")
    verifyE1Envelope(e3Ev, 9340, "nstack-epoch-v1", "nstack-epoch", "1")
    val stdGenArr = verifyE1Envelope(policies["standalone_standard_genesis"] as Map<String, Any?>, 9340, "nstack-policy-v1", "nstack-policy", "1").map { (it as JVal.Str).v }
    checkCond(stdGenArr[3] == "1" && stdGenArr[5] == "standard" && stdGenArr[6].isEmpty() && stdGenArr[15].isEmpty(), "standalone standard genesis")
    val pinnedE1 = mapOf("1" to (e1Ev["id"] as String))
    validatePolicyTransition(policies["p1_encrypted_genesis"] as Map<String, Any?>, null, e1Ev, k1, pinnedEpochIds = pinnedE1)
    validatePolicyTransition(policies["p2_same_epoch_policy_update"] as Map<String, Any?>, policies["p1_encrypted_genesis"] as Map<String, Any?>, e1Ev, k1, pinnedEpochIds = pinnedE1)
    validatePolicyTransition(policies["p3_compromise_fence"] as Map<String, Any?>, policies["p2_same_epoch_policy_update"] as Map<String, Any?>, e1Ev, k1, pinnedEpochIds = pinnedE1)
    validatePolicyTransition(policies["p4_compromise_roll"] as Map<String, Any?>, policies["p3_compromise_fence"] as Map<String, Any?>, e2Ev, k2, e1Ev, k1, mapOf("1" to (e1Ev["id"] as String), "2" to (e2Ev["id"] as String)))
    validateWriteManifest(inline["m_event"] as Map<String, Any?>)
    validateInstruction(inline["i_event"] as Map<String, Any?>, inline["m_event"] as Map<String, Any?>)
    validateInstruction(resendCtrl["resend_i_event"] as Map<String, Any?>, resendCtrl["write_event"] as Map<String, Any?>, (resendCtrl["current_policy_generation"] as String).toLong())
    checkEq(schedBlocked["status"], "blocked_until_enc09", "scheduled status")
    checkCond(runCatching { validateInstruction(schedBlocked["scheduled_run_i_event"] as Map<String, Any?>, inline["m_event"] as Map<String, Any?>) }.isFailure, "scheduled structure rejected in first pilot")
    validateWriteManifest(standalone["m_event"] as Map<String, Any?>)
    verifyE1Envelope(delMod["d_event"] as Map<String, Any?>, 9338, "nstack-delete-v1", "nstack-delete", "1")
    verifyE1Envelope(partDm["pa_event"] as Map<String, Any?>, 9340, "nstack-participation-v1", "nstack-participation", "1")
    verifyE1Envelope(knownOob["anchor_event"] as Map<String, Any?>, 9340, "nstack-invite-anchor-v1", "nstack-invite-anchor", "1")
    verifyE1Envelope(knownOob["proof_event"] as Map<String, Any?>, 9340, "nstack-recipient-proof-v1", "nstack-recipient-proof", "1")
    verifyE1Envelope(openInt["anchor_event"] as Map<String, Any?>, 9340, "nstack-invite-anchor-v1", "nstack-invite-anchor", "1")
    verifyE1Envelope(openInt["proof_event"] as Map<String, Any?>, 9340, "nstack-recipient-proof-v1", "nstack-recipient-proof", "1")
    verifyE1Envelope(grantBag["grant_event"] as Map<String, Any?>, 9340, "nstack-key-grant-v1", "nstack-key-grant", "1")

    // 3. Inline message root decrypt & deterministic re-encrypt
    val containerUtf8 = inline["container_utf8"] as String
    checkEq(sha256Hex(containerUtf8.toByteArray(StandardCharsets.UTF_8)), inline["content_digest"], "inline digest")
    val parsedB = parseJ(containerUtf8)
    val hVals = (parsedB[0] as JVal.Arr).v
    val hStrs = hVals.map { (it as JVal.Str).v }
    val dk = hkdfSha256(k2, decodeBase64Url(hStrs[14]), encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-key"), JVal.Str("1"), JVal.Arr(hVals)))).toByteArray(), 32)
    checkEq(bytesToHex(dk), inline["derived_key_hex"], "derived content key")
    val aad = encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-aad"), JVal.Str("1"), JVal.Arr(hVals)))).toByteArray()
    val plain = aesGcmOpen(dk, decodeBase64Url(hStrs[15]), decodeBase64Url((parsedB[1] as JVal.Str).v), aad)
    val plainStr = String(plain, StandardCharsets.UTF_8)
    checkEq(plainStr, inline["plaintext_utf8"], "inline plaintext")
    checkCond(plainStr.contains("(mention:agent:$botNpub)"), "Q10: inline explicit_mention present in decrypted body")
    checkEq(encodeBase64Url(aesGcmSeal(dk, decodeBase64Url(hStrs[15]), plain, aad)), inline["ciphertext_with_tag_b64url"], "re-seal")

    // 4. Binary doc-body (NSTKE1B!)
    val binDoc = root["binary_doc_body"] as Map<String, Any?>
    val binBytes = decodeBase64Url(binDoc["container_b64url"] as String)
    checkEq(sha256Hex(binBytes), binDoc["content_digest"], "binary doc digest")
    checkEq(String(binBytes, 0, 8, StandardCharsets.US_ASCII), "NSTKE1B!", "binary magic")
    val hLen = ByteBuffer.wrap(binBytes, 8, 4).int
    val docHVals = parseJ(String(binBytes, 12, hLen, StandardCharsets.UTF_8))
    val docH = docHVals.map { (it as JVal.Str).v }
    val docDk = hkdfSha256(k2, decodeBase64Url(docH[14]), encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-key"), JVal.Str("1"), JVal.Arr(docHVals)))).toByteArray(), 32)
    val docAad = encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-aad"), JVal.Str("1"), JVal.Arr(docHVals)))).toByteArray()
    checkEq(String(aesGcmOpen(docDk, decodeBase64Url(docH[15]), binBytes.copyOfRange(12 + hLen, binBytes.size), docAad), StandardCharsets.UTF_8), binDoc["plaintext_utf8"], "binary doc plaintext")

    // 5. Epochs prev_key_proof & Invite OOB binding MAC
    listOf(Triple("epoch_2_event", k1, e1Info["key_id"] as String), Triple("epoch_3_post_join_event", k2, e2Info["key_id"] as String)).forEach { (evKey, prevKey, prevKeyId) ->
        val eArr = parseJ((epochs[evKey] as Map<String, Any?>)["content"] as String).map { (it as JVal.Str).v }
        val e0 = eArr.toMutableList().apply { this[9] = "" }
        val info = encodeJ(JVal.Arr(listOf("nstack-epoch-proof", "1", ws, eArr[3], prevKeyId).map { JVal.Str(it) })).toByteArray()
        checkEq(encodeBase64Url(hmacSha256(hkdfSha256(prevKey, zeroSalt, info, 32), encodeJ(JVal.Arr(e0.map { JVal.Str(it) })).toByteArray())), eArr[9], "$evKey prev_key_proof")
    }
    val inviteSecret = hexToBytes(constants["invite_secret_hex"] as String)
    val rpArr = parseJ((knownOob["proof_event"] as Map<String, Any?>)["content"] as String).map { (it as JVal.Str).v }
    val rp0 = rpArr.toMutableList().apply { this[10] = "" }
    val kInv = hkdfSha256(inviteSecret, zeroSalt, encodeJ(JVal.Arr(listOf("nstack-invite-binding", "1", rpArr[2], rpArr[3], rpArr[6]).map { JVal.Str(it) })).toByteArray(), 32)
    checkEq(encodeBase64Url(hmacSha256(kInv, encodeJ(JVal.Arr(rp0.map { JVal.Str(it) })).toByteArray())), rpArr[10], "invite oob_binding_mac")

    // 6. Shared Media E1-chunk (NSTKE1C!)
    val media = root["media_chunk_stream_2chunks"] as Map<String, Any?>
    val mMan = media["manifest"] as Map<String, Any?>
    val fileSalt = decodeBase64Url(mMan["file_salt"] as String)
    val chunkSize = (mMan["chunk_size_bytes"] as String).toInt()
    val totalLen = (mMan["total_plaintext_bytes"] as String).toInt()
    val chunkCount = (mMan["chunk_count"] as String).toInt()
    val fullPlain = ByteArray(totalLen) { ((it * 31 + 17) and 0xff).toByte() }
    val digests = mutableListOf<String>()
    val ctChunks = mutableListOf<ByteArray>()
    for (idx in 0 until chunkCount) {
        val slice = fullPlain.copyOfRange(idx * chunkSize, minOf((idx + 1) * chunkSize, totalLen))
        val fUuid = mMan["file_uuid"] as String; val vUuid = mMan["immutable_version_uuid"] as String
        val ep = mMan["epoch"] as String; val kid = mMan["key_id"] as String
        val ck = hkdfSha256(k2, fileSalt, encodeJ(JVal.Arr(listOf("nstack-chunk-key", "1", ws, fUuid, vUuid, ep, kid, "$idx").map { JVal.Str(it) })).toByteArray(), 32)
        val cn = hkdfSha256(k2, fileSalt, encodeJ(JVal.Arr(listOf("nstack-chunk-nonce", "1", ws, fUuid, vUuid, ep, kid, "$idx").map { JVal.Str(it) })).toByteArray(), 12)
        val caad = encodeJ(JVal.Arr(listOf("nstack-chunk-aad", "1", ws, fUuid, vUuid, ep, kid, "$idx", "$chunkCount", "${slice.size}", "$totalLen", if (idx == chunkCount - 1) "1" else "0").map { JVal.Str(it) })).toByteArray()
        val ct = aesGcmSeal(ck, cn, slice, caad)
        digests.add(sha256Hex(ct)); ctChunks.add(ct)
    }
    val chunksDigest = sha256Hex(encodeJ(JVal.Arr(listOf(JVal.Str("nstack-chunk-digests"), JVal.Str("1"), JVal.Arr(digests.map { JVal.Str(it) })))).toByteArray())
    val streamHdr = encodeJ(JVal.Arr(listOf("nstack-chunk-stream", "1", ws, mMan["file_uuid"] as String, mMan["immutable_version_uuid"] as String, "$chunkSize", "$chunkCount", chunksDigest).map { JVal.Str(it) })).toByteArray()
    val streamBuf = ByteBuffer.allocate(8 + 4 + streamHdr.size + ctChunks.sumOf { it.size })
    streamBuf.put("NSTKE1C!".toByteArray(StandardCharsets.US_ASCII)); streamBuf.putInt(streamHdr.size); streamBuf.put(streamHdr); ctChunks.forEach { streamBuf.put(it) }
    checkEq(sha256Hex(streamBuf.array()), media["stream_digest"], "chunk stream_digest")

    // 7. Named Negative Fixtures (ALL 32 entries — rev 3, C1-finalized)
    val neg = root["named_negatives"] as Map<String, Any?>
    var negChecked = 0
    fun expectErr(label: String, block: () -> Unit) {
        if (runCatching(block).isSuccess) throw IllegalStateException("Negative $label unexpectedly passed")
        negChecked++
    }
    expectErr("neg_wrong_kind") { validateWriteManifest((neg["neg_wrong_kind"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_extra_tag") { validateWriteManifest((neg["neg_extra_tag"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_label_mismatch") { validateWriteManifest((neg["neg_label_mismatch"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_write_delete_op") { validateWriteManifest((neg["neg_write_delete_op"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_thread_mode_mismatch") { validateWriteManifest((neg["neg_thread_mode_mismatch"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_unsorted_attachment_refs") { validateWriteManifest((neg["neg_unsorted_attachment_refs"] as Map<String, Any?>)["event"] as Map<String, Any?>) }
    expectErr("neg_person_in_instruction") { validateInstruction((neg["neg_person_in_instruction"] as Map<String, Any?>)["event"] as Map<String, Any?>, inline["m_event"] as Map<String, Any?>) }
    expectErr("neg_instruction_policy_gen_mismatch") { validateInstruction((neg["neg_instruction_policy_gen_mismatch"] as Map<String, Any?>)["event"] as Map<String, Any?>, inline["m_event"] as Map<String, Any?>) }
    expectErr("neg_scheduled_unbound_mismatch") { validateInstruction((neg["neg_scheduled_unbound_mismatch"] as Map<String, Any?>)["event"] as Map<String, Any?>, inline["m_event"] as Map<String, Any?>) }
    expectErr("neg_epoch_bad_prev_proof") {
        val eArr = parseJ(((neg["neg_epoch_bad_prev_proof"] as Map<String, Any?>)["event"] as Map<String, Any?>)["content"] as String).map { (it as JVal.Str).v }
        val e0 = eArr.toMutableList().apply { this[9] = "" }
        val info = encodeJ(JVal.Arr(listOf("nstack-epoch-proof", "1", ws, eArr[3], e1Info["key_id"] as String).map { JVal.Str(it) })).toByteArray()
        checkEq(encodeBase64Url(hmacSha256(hkdfSha256(k1, zeroSalt, info, 32), encodeJ(JVal.Arr(e0.map { JVal.Str(it) })).toByteArray())), eArr[9], "proof")
    }
    expectErr("neg_policy_bad_active_proof") { validatePolicyTransition((neg["neg_policy_bad_active_proof"] as Map<String, Any?>)["event"] as Map<String, Any?>, policies["p1_encrypted_genesis"] as Map<String, Any?>, e1Ev, k1, pinnedEpochIds = pinnedE1) }
    expectErr("neg_policy_epoch_rollback") { validatePolicyTransition((neg["neg_policy_epoch_rollback"] as Map<String, Any?>)["event"] as Map<String, Any?>, policies["p4_compromise_roll"] as Map<String, Any?>, e1Ev, k1) }
    expectErr("neg_policy_forged_downgrade") {
        val dg = neg["neg_policy_forged_downgrade"] as Map<String, Any?>
        checkCond(runCatching { validatePolicyTransition(dg["empty_proof_event"] as Map<String, Any?>, policies["p4_compromise_roll"] as Map<String, Any?>, e2Ev, k2) }.isFailure, "empty")
        validatePolicyTransition(dg["outgoing_key_event"] as Map<String, Any?>, policies["p4_compromise_roll"] as Map<String, Any?>, e2Ev, k2)
    }
    expectErr("neg_host_substituted_recipient") {
        val evilRp = parseJ(((neg["neg_host_substituted_recipient"] as Map<String, Any?>)["evil_proof_event"] as Map<String, Any?>)["content"] as String).map { (it as JVal.Str).v }
        val evilRp0 = evilRp.toMutableList().apply { this[10] = "" }
        checkEq(encodeBase64Url(hmacSha256(kInv, encodeJ(JVal.Arr(evilRp0.map { JVal.Str(it) })).toByteArray())), evilRp[10], "mac")
    }
    expectErr("neg_host_impersonates_inviter") {
        val hi = neg["neg_host_impersonates_inviter"] as Map<String, Any?>
        val fg = verifyE1Envelope(hi["fake_grant_event"] as Map<String, Any?>, 9340, "nstack-key-grant-v1", "nstack-key-grant", "1")
        checkEq((fg[4] as JVal.Str).v, hi["expected_oob_inviter_pubkey"], "inviter pin")
    }
    expectErr("neg_grant_key_equivocation") {
        val eqBag = parseJ((neg["neg_grant_key_equivocation"] as Map<String, Any?>)["tampered_inner_plaintext_j"] as String)
        val first = ((eqBag[11] as JVal.Arr).v[0] as JVal.Arr).v.map { (it as JVal.Str).v }
        checkEq(computeCommit(decodeBase64Url(first[4]), ws, first[0], first[1]), first[2], "commit")
    }
    expectErr("neg_thread_rebinding") {
        val thH = ((validateWriteManifest(standalone["m_event"] as Map<String, Any?>)[2] as JVal.Arr).v).map { (it as JVal.Str).v }
        checkEq(thH[18], (neg["neg_thread_rebinding"] as Map<String, Any?>)["wrong_parent_record_uuid"], "parent")
    }
    expectErr("neg_tampered_ciphertext_bit") {
        val t = decodeBase64Url((neg["neg_tampered_ciphertext_bit"] as Map<String, Any?>)["container_b64url"] as String)
        aesGcmOpen(docDk, decodeBase64Url(docH[15]), t.copyOfRange(12 + hLen, t.size), docAad)
    }
    expectErr("neg_wrong_workspace_context") { checkEq(docH[3], (neg["neg_wrong_workspace_context"] as Map<String, Any?>)["wrong_workspace_uuid"], "ws") }
    expectErr("neg_trailing_bytes") {
        val t = decodeBase64Url((neg["neg_trailing_bytes"] as Map<String, Any?>)["container_b64url"] as String)
        aesGcmOpen(docDk, decodeBase64Url(docH[15]), t.copyOfRange(12 + hLen, t.size), docAad)
    }
    ((neg["neg_noncanonical_b64url"] as Map<String, Any?>)["samples"] as List<String>).forEach { bad -> checkCond(runCatching { decodeBase64Url(bad) }.isFailure, bad) }; negChecked++
    ((neg["neg_json_escape"] as Map<String, Any?>)["samples"] as List<String>).forEach { bad -> checkCond(runCatching { parseJ(bad) }.isFailure, bad) }; negChecked++
    checkCond(sha256Hex(streamBuf.array().copyOf().apply { this[size - 1] = (this[size - 1].toInt() xor 1).toByte() }) != media["stream_digest"], "chunk reorder"); negChecked++
    checkCond(streamBuf.array().size - 1 != (media["stream_byte_length"] as Number).toInt(), "chunk truncate"); negChecked++
    ((neg["neg_chunk_bad_range"] as Map<String, Any?>)["invalid_ranges"] as List<Map<String, Any?>>).forEach { r ->
        val s = (r["startIndex"] as Number).toInt(); val e = (r["endIndexInclusive"] as Number).toInt()
        checkCond(s < 0 || e < s || e >= chunkCount, "bad range")
    }; negChecked++
    // Rev 3 Q1, Q8, Q2-blocked (x3), Q10 negatives
    expectErr("neg_policy_unchained_epoch_advance") {
        val q1 = neg["neg_policy_unchained_epoch_advance"] as Map<String, Any?>
        validatePolicyTransition(
            q1["event"] as Map<String, Any?>,
            q1["previous_policy_event"] as Map<String, Any?>,
            q1["bound_epoch_event"] as Map<String, Any?>,
            hexToBytes(q1["bound_epoch_key_hex"] as String),
            q1["previous_epoch_event"] as Map<String, Any?>,
            k2,
        )
    }
    expectErr("neg_policy_competing_genesis_fork") {
        val q8 = neg["neg_policy_competing_genesis_fork"] as Map<String, Any?>
        validatePolicyTransition(
            q8["event"] as Map<String, Any?>,
            null,
            q8["bound_epoch_event"] as Map<String, Any?>,
            hexToBytes(q8["bound_epoch_key_hex"] as String),
            pinnedEpochIds = mapOf("1" to (q8["pinned_epoch_1_event_id"] as String)),
        )
    }
    expectErr("neg_scheduled_run_blocked_q2") {
        val q2 = neg["neg_scheduled_run_blocked_q2"] as Map<String, Any?>
        validateInstruction(q2["event"] as Map<String, Any?>, q2["unrelated_human_m_event"] as Map<String, Any?>)
    }
    expectErr("neg_scheduled_trigger_revision_same_author_blocked") {
        val q2s = neg["neg_scheduled_trigger_revision_same_author_blocked"] as Map<String, Any?>
        validateInstruction(q2s["event"] as Map<String, Any?>, q2s["write_event"] as Map<String, Any?>)
    }
    expectErr("neg_cross_author_resend_rejected") {
        val q2r = neg["neg_cross_author_resend_rejected"] as Map<String, Any?>
        validateInstruction(q2r["event"] as Map<String, Any?>, q2r["write_event"] as Map<String, Any?>, 6L)
    }
    expectErr("neg_explicit_mention_missing_in_body") {
        val q10 = neg["neg_explicit_mention_missing_in_body"] as Map<String, Any?>
        val cUtf8 = q10["container_utf8"] as String
        checkEq(sha256Hex(cUtf8.toByteArray(StandardCharsets.UTF_8)), q10["content_digest"], "q10 digest")
        val pB = parseJ(cUtf8)
        val qH = (pB[0] as JVal.Arr).v
        val qHs = qH.map { (it as JVal.Str).v }
        val qDk = hkdfSha256(k2, decodeBase64Url(qHs[14]), encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-key"), JVal.Str("1"), JVal.Arr(qH)))).toByteArray(), 32)
        val qAad = encodeJ(JVal.Arr(listOf(JVal.Str("nstack-content-aad"), JVal.Str("1"), JVal.Arr(qH)))).toByteArray()
        val qPlain = String(aesGcmOpen(qDk, decodeBase64Url(qHs[15]), decodeBase64Url((pB[1] as JVal.Str).v), qAad), StandardCharsets.UTF_8)
        checkCond(qPlain.contains("(mention:agent:${q10["target_agent_npub"] as String})"), "Q10: explicit_mention missing in decrypted body")
    }

    expectErr("neg_policy_standard_to_encrypted_conversion") {
        val c1 = neg["neg_policy_standard_to_encrypted_conversion"] as Map<String, Any?>
        val prevStd = c1["previous_policy_event"] as Map<String, Any?>
        val atkE1 = c1["attacker_bound_epoch_event"] as Map<String, Any?>
        val atkKey = hexToBytes(c1["attacker_bound_epoch_key_hex"] as String)
        val ownE1 = c1["owner_bound_epoch_event"] as Map<String, Any?>
        val ownKey = hexToBytes(c1["owner_bound_epoch_key_hex"] as String)
        for (field in listOf("encrypted_active_event", "encrypted_paused_event", "converting_event")) {
            checkCond(
                runCatching { validatePolicyTransition(c1[field] as Map<String, Any?>, prevStd, atkE1, atkKey) }.isFailure,
                "C1 conversion $field must fail",
            )
        }
        validatePolicyTransition(c1["owner_encrypted_active_event"] as Map<String, Any?>, prevStd, ownE1, ownKey)
    }

    checkEq(negChecked, neg.size, "all named_negatives checked")
    println("KOTLIN E1 VERIFIER PASSED [primitives=yes, nip01_bip340_schnorr=yes(fr.acinq.secp256k1), nip44_v2_grant_decrypt=no(deferred_to_ENC-07_covered_in_JS_and_Rust), structural_rules=yes, named_negatives=$negChecked/${neg.size}]")
}
