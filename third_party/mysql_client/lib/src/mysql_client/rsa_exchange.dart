import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;
import 'package:mysql_client/exception.dart';

/// RSA public key (modulus and exponent) parsed from the PEM the server
/// sends during the caching_sha2_password full-authentication exchange.
class RsaPublicKey {
  final BigInt modulus;
  final BigInt exponent;

  const RsaPublicKey({required this.modulus, required this.exponent});
}

/// Parses the PKCS#8 (SubjectPublicKeyInfo) PEM the server sends in answer
/// to the caching_sha2_password public-key request (issue #2269).
///
/// The DER layout MySQL emits is
/// `SEQUENCE { AlgorithmIdentifier, BIT STRING { SEQUENCE { INTEGER n, INTEGER e } } }`.
RsaPublicKey parseRsaPublicKeyPem(String pem) {
  final body = pem
      .split('\n')
      .map((line) => line.trim())
      .where((line) => line.isNotEmpty && !line.startsWith('-----'))
      .join();

  Uint8List der;
  try {
    der = base64.decode(body);
  } on FormatException catch (e) {
    throw MySQLClientException('Invalid base64 in the RSA public key PEM: $e');
  }

  // SubjectPublicKeyInfo ::= SEQUENCE { AlgorithmIdentifier, BIT STRING }
  final outer = _readTlvAt(der, 0);
  if (outer.tag != 0x30) {
    throw MySQLClientException('Expected a SEQUENCE in the RSA public key DER');
  }

  // AlgorithmIdentifier (rsaEncryption OID) — skipped.
  final algorithmIdentifier = _readTlvAt(der, outer.valueOffset);
  if (algorithmIdentifier.tag != 0x30) {
    throw MySQLClientException(
      'Expected the AlgorithmIdentifier SEQUENCE in the RSA public key DER',
    );
  }

  final bitString = _readTlvAt(der, algorithmIdentifier.next);
  if (bitString.tag != 0x03) {
    throw MySQLClientException(
      'Expected a BIT STRING in the RSA public key DER',
    );
  }

  // The first BIT STRING byte is the unused-bits count (always 0 for RSA
  // keys); the inner SEQUENCE holds the INTEGER modulus and exponent.
  final innerSequence = _readTlvAt(der, bitString.valueOffset + 1);
  if (innerSequence.tag != 0x30) {
    throw MySQLClientException('Expected the algorithm parameters SEQUENCE');
  }

  final modulusTlv = _readTlvAt(der, innerSequence.valueOffset);
  final exponentTlv = _readTlvAt(der, modulusTlv.next);

  return RsaPublicKey(
    modulus: _derInteger(der, modulusTlv),
    exponent: _derInteger(der, exponentTlv),
  );
}

/// One DER tag-length-value triple: [tag], the value's [valueOffset] and the
/// offset just past it ([next]).
class _DerTlv {
  final int tag;
  final int valueOffset;
  final int next;

  const _DerTlv(this.tag, this.valueOffset, this.next);
}

/// Encrypts [message] with [key] using RSAES-OAEP with SHA-1 — the padding
/// MySQL uses for the caching_sha2_password full authentication over a
/// plaintext connection (parity with sqlx over plaintext).
///
/// The ciphertext is exactly the key size in bytes, ready to be sent as the
/// auth packet.
Uint8List rsaEncryptOaepSha1(Uint8List message, RsaPublicKey key) {
  final keyBytes = (key.modulus.bitLength + 7) >> 3;
  const hashLength = 20; // SHA-1
  final maxMessageLength = keyBytes - 2 * hashLength - 2;
  if (message.length > maxMessageLength) {
    throw MySQLClientException(
      'The password is too long for the RSA key: ${message.length} > '
      '$maxMessageLength bytes',
    );
  }

  final random = Random.secure();
  final seed = Uint8List.fromList(
    List<int>.generate(hashLength, (_) => random.nextInt(256)),
  );

  // DB = lHash || PS || 0x01 || M — PS is the zero padding, and a fresh
  // Uint8List is already zero-filled.
  final lHash = crypto.sha1.convert(const <int>[]).bytes;
  final db = Uint8List(keyBytes - hashLength - 1);
  db.setRange(0, hashLength, lHash);
  db[db.length - message.length - 1] = 0x01;
  db.setRange(db.length - message.length, db.length, message);

  final dbMask = _mgf1Sha1(seed, db.length);
  final maskedDb = _xorBytes(db, dbMask);

  final seedMask = _mgf1Sha1(maskedDb, hashLength);
  final maskedSeed = _xorBytes(seed, seedMask);

  final encoded = Uint8List(keyBytes);
  encoded.setRange(1, 1 + hashLength, maskedSeed);
  encoded.setRange(1 + hashLength, keyBytes, maskedDb);

  final ciphertext = _toBigInt(encoded).modPow(key.exponent, key.modulus);
  return _fromBigInt(ciphertext, keyBytes);
}

_DerTlv _readTlvAt(Uint8List der, int start) {
  if (start < 0 || start + 2 > der.length) {
    throw MySQLClientException(
        'Truncated TLV header in the RSA public key DER');
  }
  final tag = der[start];
  var offset = start + 1;
  var lengthByte = der[offset];
  offset += 1;
  var length = lengthByte;
  if (lengthByte & 0x80 != 0) {
    final count = lengthByte & 0x7f;
    if (count == 0 || offset + count > der.length) {
      throw MySQLClientException(
        'Malformed length in the RSA public key DER',
      );
    }
    length = 0;
    for (var i = 0; i < count; i++) {
      length = (length << 8) | der[offset + i];
    }
    offset += count;
  }
  if (offset + length > der.length) {
    throw MySQLClientException('Truncated value in the RSA public key DER');
  }
  return _DerTlv(tag, offset, offset + length);
}

BigInt _derInteger(Uint8List der, _DerTlv tlv) {
  var result = BigInt.zero;
  for (var i = tlv.valueOffset; i < tlv.next; i++) {
    result = (result << 8) | BigInt.from(der[i]);
  }
  return result;
}

/// MGF1 with SHA-1 (RFC 3447 B.2.1), [length] bytes long.
Uint8List _mgf1Sha1(Uint8List seed, int length) {
  final output = Uint8List(length);
  var counter = 0;
  var produced = 0;
  while (produced < length) {
    final counterBytes = Uint8List(4)
      ..buffer.asByteData().setUint32(0, counter, Endian.big);
    final digest = crypto.sha1.convert(<int>[...seed, ...counterBytes]).bytes;
    final take =
        digest.length > length - produced ? length - produced : digest.length;
    output.setRange(produced, produced + take, digest);
    produced += take;
    counter += 1;
  }
  return output;
}

Uint8List _xorBytes(Uint8List a, Uint8List b) {
  final out = Uint8List(a.length);
  for (var i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i];
  }
  return out;
}

BigInt _toBigInt(Uint8List bytes) {
  var result = BigInt.zero;
  for (final byte in bytes) {
    result = (result << 8) | BigInt.from(byte);
  }
  return result;
}

Uint8List _fromBigInt(BigInt value, int length) {
  final out = Uint8List(length);
  var v = value;
  final mask = BigInt.from(0xff);
  for (var i = length - 1; i >= 0; i--) {
    out[i] = (v & mask).toInt();
    v = v >> 8;
  }
  return out;
}
