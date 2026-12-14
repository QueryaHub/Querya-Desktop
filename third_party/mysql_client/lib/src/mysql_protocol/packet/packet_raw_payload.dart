import 'dart:typed_data';
import 'package:mysql_client/mysql_protocol.dart';

/// Payload that is sent as-is, without any extra framing.
///
/// Used by the caching_sha2_password full-authentication exchange over a
/// plaintext connection (issue #2269): the single-byte public-key request
/// (0x02) and the RSA-encrypted password, which MySQL reads as the exact
/// cipher-length blob.
class MySQLPacketRawPayload extends MySQLPacketPayload {
  final Uint8List data;

  MySQLPacketRawPayload(this.data);

  @override
  Uint8List encode() => data;
}
