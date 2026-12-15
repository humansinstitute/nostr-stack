// Run from the repository root with swift scripts/check-execution-vector.swift.
// Public test vector only. No keychain, network or signing operations.
import CryptoKit
import Foundation

func bytes(_ text: String) -> Data {
    var result = Data()
    var i = text.startIndex
    while i < text.endIndex {
        let end = text.index(i, offsetBy: 2)
        result.append(UInt8(text[i..<end], radix: 16)!)
        i = end
    }
    return result
}
func hash(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

let file = URL(fileURLWithPath: "tests/fixtures/execution-p256-v2.json")
let v = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
let ctx = v["ctx"] as! [String: String]
let binding = v["enrollment"] as! [String: String]
let proof = v["proof"] as! [String: Any]
let raw = bytes(binding["public_key"]!)
precondition(hash(raw) == binding["verified_fingerprint"])
let challenge: [Any] = ["nstack.execution.v2", proof["device_suite"]!, v["tower"]!,
    ctx["workspace"]!, ctx["app"]!, ctx["actor"]!, hash(raw), proof["created_at"]!,
    proof["nonce"]!, v["intent"]!]
// This fixture uses ASCII field names with no embedded digits.
let message = try JSONSerialization.data(withJSONObject: challenge, options: [.sortedKeys, .withoutEscapingSlashes])
precondition(message == Data((v["message"] as! String).utf8))
precondition(hash(message) == v["sha256"] as! String)
precondition("p256-v2." + hash(message) == v["id"] as! String)
let key = try P256.Signing.PublicKey(x963Representation: raw)
let der = bytes(v["der"] as! String)
let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
precondition(signature.derRepresentation == der && key.isValidSignature(signature, for: message))
var wire = signature.rawRepresentation
precondition(wire.count == 64 && wire[0] == 0)
let order = bytes("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551")
var complement = order
var borrow = 0
for i in (0..<32).reversed() {
    let difference = Int(order[i]) - Int(wire[32+i]) - borrow
    complement[i] = UInt8(truncatingIfNeeded: difference)
    borrow = difference < 0 ? 1 : 0
}
if complement.lexicographicallyPrecedes(wire.suffix(32)) {
    wire.replaceSubrange(32..<64, with: complement)
}
precondition(wire == bytes(proof["sig"] as! String))
let normalized = try P256.Signing.ECDSASignature(rawRepresentation: wire)
precondition(key.isValidSignature(normalized, for: message))
print("P-256 execution vector passed")
