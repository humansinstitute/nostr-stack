#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FIXTURE="$ROOT/docs/contract/fixtures/workspace-encryption-e1-vectors.json"

echo "=== 1/4 JS/TS (Bun + nostr-tools: vectors + security + keyring regressions) ==="
bun test "$ROOT/tests/workspace-e1-vectors.test.ts" "$ROOT/tests/workspace-e1-security.test.ts" "$ROOT/tests/workspace-e1-keyring.test.ts"

echo "=== 2/4 Swift (Apple CryptoKit — primitives, NIP-01 IDs, structural & negative fixtures ONLY; NO BIP-340/NIP-44 until ENC-06) ==="
swift "$ROOT/docs/contract/fixtures/verifiers/swift/verify_e1.swift"

echo "=== 3/4 Kotlin (JVM javax.crypto + vetted fr.acinq.secp256k1 JNI) ==="
JAVA_BIN="${JAVA_BIN:-/opt/homebrew/opt/openjdk/bin/java}"
if [ ! -x "$JAVA_BIN" ]; then
  JAVA_BIN="$(command -v java)"
fi
KOTLIN_JAR="$(find "$HOME/.gradle/caches" -name 'kotlin-compiler-embeddable-2.4.21.jar' | head -n 1)"
KOTLIN_STDLIB="$(find "$HOME/.gradle/caches" -name 'kotlin-stdlib-2.4.21.jar' | head -n 1)"
KOTLIN_REFLECT="$(find "$HOME/.gradle/caches" -name 'kotlin-reflect-2.4.21.jar' -o -name 'kotlin-reflect-2.2.10.jar' | head -n 1)"
COROUTINES="$(find "$HOME/.gradle/caches" -name 'kotlinx-coroutines-core-jvm-*.jar' | head -n 1)"
ANNOTATIONS="$(find "$HOME/.gradle/caches" -name 'annotations-13.0.jar' -o -name 'annotations-23.0.0.jar' | head -n 1)"
SECP_JVM="$(find "$HOME/.gradle/caches" -name 'secp256k1-kmp-jvm-0.24.0.jar' | head -n 1)"
SECP_JNI="$(find "$HOME/.gradle/caches" -name 'secp256k1-kmp-jni-jvm-0.24.0.jar' | head -n 1)"
SECP_DARWIN="$(find "$HOME/.gradle/caches" -name 'secp256k1-kmp-jni-jvm-darwin-0.24.0.jar' | head -n 1)"
SECP_COMMON="$(find "$HOME/.gradle/caches" -name 'secp256k1-kmp-jni-common-0.24.0.jar' | head -n 1)"
SECP_EXTRACT="$(find "$HOME/.gradle/caches" -name 'secp256k1-kmp-jni-jvm-extract-0.24.0.jar' | head -n 1)"
SECP_CP="$SECP_JVM:$SECP_JNI:$SECP_DARWIN:$SECP_COMMON:$SECP_EXTRACT"

TMP_KT="$(mktemp -d /tmp/e1-kotlin-XXXXXX)"
trap 'rm -rf "$TMP_KT" "${TMP_RS:-}"' EXIT
"$JAVA_BIN" --enable-native-access=ALL-UNNAMED \
  -cp "$KOTLIN_JAR:$KOTLIN_STDLIB:$KOTLIN_REFLECT:$COROUTINES:$ANNOTATIONS" \
  org.jetbrains.kotlin.cli.jvm.K2JVMCompiler \
  -no-stdlib -no-reflect \
  "$ROOT/docs/contract/fixtures/verifiers/kotlin/VerifyE1.kt" \
  -cp "$KOTLIN_STDLIB:$SECP_CP" \
  -d "$TMP_KT/verify-e1.jar"
"$JAVA_BIN" --enable-native-access=ALL-UNNAMED \
  -cp "$TMP_KT/verify-e1.jar:$KOTLIN_STDLIB:$SECP_CP" \
  VerifyE1Kt "$FIXTURE"

echo "=== 4/4 Rust (aes-gcm/hkdf/hmac/sha2 + k256 BIP-340 + nostr::nip44 v2 decrypt) ==="
TMP_RS="$(mktemp -d /tmp/e1-rust-XXXXXX)"
CARGO_TARGET_DIR="$TMP_RS" cargo run --offline --quiet \
  --manifest-path "$ROOT/docs/contract/fixtures/verifiers/rust/Cargo.toml" \
  -- "$FIXTURE"

echo "=== VERIFICATION COMPLETE (see per-runner truthful coverage lines above) ==="
