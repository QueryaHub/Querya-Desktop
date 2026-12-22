import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as crypto;
import 'package:flutter_test/flutter_test.dart';
import 'package:mysql_client/mysql_client.dart';
import 'package:mysql_client/src/mysql_client/rsa_exchange.dart';

/// The fake MySQL 8 server's key pair (issue #2269): the client encrypts
/// the password with [kPublicKeyPem] over plaintext, and the test decrypts
/// it with the private exponent to prove the scramble XOR and the OAEP
/// padding are the wire contract sqlx implements.
const kPublicKeyPem = '''
-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAptHnNZ6MCYcf73hSYAHb
yucW+oDV9y++2BoqlEtaTIBbCZK16kBqQpFhCZF1XzurIziyaLUap5dlUBQsahX4
Vz7ZkX3ArOmtDmv0Ik7uF1g6h76WpEqPDu28nxfZF24eEO28w6fvwSdSx8wB53Fd
Vu94P2f467IZ9vXzUepXd58ppoX91B1iyMOdW0wOOFNgO+wHjq5OgkMYSedP7F2P
t4YD79WtxR7vAAx5VN0DZd6rWdfw3XpWKFRk9oxcbI7ZESgoJFbzDr/x4J+2iB+i
u+CZeSXEmGJXh2GXbA240LGQopiZDqVN4tLWo/JFMvJReJhlb2Z3CmvcRm2Jx5uV
VQIDAQAB
-----END PUBLIC KEY-----
''';

final kModulus = BigInt.parse('''
21059065731269195484486471640050202600867777850166191663490190632634521687255024797692138630712471136421853750771333992803105481736791167493969011714290805906542546829046936039767765031865889511175235741243422733539415883621353590624442197402385799824562741455670402784162229045489026665651518419127310382539577879395528808750454356647396978908992050356324783056720537349118618515041815219181962363183890236250383744896994035543179695156700057430674711432428270966901187596913949824217309756058143384030155164912299393645099203967507926378923322417180839616054322595170774592558909740473728369596031628137649105769813
''');

final kPrivateExponent = BigInt.parse('''
8043234727244140442378822216795041294266160296740924112010359975669846229666913738972365565487646139063054781811148834610289352783215888941232255553663017267294299245889708958472724209418116184052173975602546873418452461707525546285615951953539511350971664576909010972280768958567463058545907770407185348510625990132812764911357839429646520564987182742857922397747479142052324094386905102556075763387355484957376995687230547267971501416427467977665421772655667634524720312420714866795200129645244592235025189842197912351924746237188182521271484810060157356631727354011205548468532922334561050298216317318796906564917
''');

const kExponent = 65537;

/// The 20-byte handshake scramble the fake server advertises.
final kScramble =
    Uint8List.fromList(List<int>.generate(20, (i) => (i * 13 + 7) & 0xff));

const kPassword = 'hunter2';

void main() {
  group('caching_sha2_password full auth over plaintext (#2269)', () {
    test('parseRsaPublicKeyPem reads the server public key', () {
      final key = parseRsaPublicKeyPem(kPublicKeyPem);
      expect(key.modulus, kModulus);
      expect(key.exponent, BigInt.from(kExponent));
    });

    test('rsaEncryptOaepSha1 round-trips through the private key', () {
      final message = Uint8List.fromList(utf8.encode('s3cret message'));
      final cipher =
          rsaEncryptOaepSha1(message, parseRsaPublicKeyPem(kPublicKeyPem));
      expect(cipher.length, 256);
      expect(_rsaDecryptOaepSha1(cipher), message);
    });

    test('plaintext full auth encrypts the password with the server key',
        () async {
      final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      final observation = _FullAuthObservation();
      server.listen((socket) => _serveFullAuth(socket, observation));

      final conn = await MySQLConnection.createConnection(
        host: InternetAddress.loopbackIPv4.address,
        port: server.port,
        userName: 'querya',
        password: kPassword,
        secure: false,
      );
      await conn.connect();

      expect(conn.connected, isTrue);
      expect(observation.publicKeyRequest, [0x02]);
      expect(observation.cipherLength, 256);
      expect(observation.trailingNul, isTrue);
      expect(observation.recoveredPassword, kPassword);

      await conn.close();
      await server.close();
    });

    test('fast auth over plaintext connects without the RSA exchange',
        () async {
      final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
      final observation = _FullAuthObservation();
      server.listen((socket) => _serveFastAuth(socket, observation));

      final conn = await MySQLConnection.createConnection(
        host: InternetAddress.loopbackIPv4.address,
        port: server.port,
        userName: 'querya',
        password: kPassword,
        secure: false,
      );
      await conn.connect();

      expect(conn.connected, isTrue);
      expect(observation.publicKeyRequest, isNull);

      await conn.close();
      await server.close();
    });
  });
}

class _FullAuthObservation {
  List<int>? publicKeyRequest;
  int? cipherLength;
  String? recoveredPassword;
  bool trailingNul = false;
}

/// Serves one client through the caching_sha2_password full-authentication
/// exchange over plaintext: handshake -> [0x01][0x04] -> [0x02] ->
/// [0x01][PEM] -> RSA ciphertext -> OK, then answers the charset query
/// connect() runs with an OK packet.
Future<void> _serveFullAuth(
    Socket socket, _FullAuthObservation observation) async {
  final reader = _PacketReader(socket);
  try {
    socket.add(_packet(0, _handshakePayload()));

    final response = await reader.readPacket();
    socket.add(_packet(response.sequenceId + 1, [0x01, 0x04]));

    final request = await reader.readPacket();
    observation.publicKeyRequest = request.payload.toList();

    final pemBytes = utf8.encode(kPublicKeyPem);
    socket.add(_packet(request.sequenceId + 1, [0x01, ...pemBytes]));

    final cipher = await reader.readPacket();
    observation.cipherLength = cipher.payload.length;

    final plain = _rsaDecryptOaepSha1(cipher.payload);
    final recovered = Uint8List.fromList(plain);
    for (var i = 0; i < recovered.length; i++) {
      recovered[i] ^= kScramble[i % kScramble.length];
    }
    observation.trailingNul = recovered.isNotEmpty && recovered.last == 0;
    observation.recoveredPassword =
        utf8.decode(recovered.sublist(0, recovered.length - 1));

    socket.add(_packet(cipher.sequenceId + 1, _okPacket()));

    // connect() runs a charset/collation query right after the handshake.
    final query = await reader.readPacket();
    socket.add(_packet(query.sequenceId + 1, _okPacket()));

    await reader.drain();
  } catch (_) {
    // A protocol mismatch fails the test through connect()'s error instead.
  } finally {
    await reader.close();
    socket.destroy();
  }
}

/// Serves one client through the fast-auth path: [0x01][0x03] then OK.
Future<void> _serveFastAuth(
    Socket socket, _FullAuthObservation observation) async {
  final reader = _PacketReader(socket);
  try {
    socket.add(_packet(0, _handshakePayload()));

    final response = await reader.readPacket();
    socket.add(_packet(response.sequenceId + 1, [0x01, 0x03]));
    socket.add(_packet(response.sequenceId + 2, _okPacket()));

    final query = await reader.readPacket();
    socket.add(_packet(query.sequenceId + 1, _okPacket()));

    await reader.drain();
  } catch (_) {
  } finally {
    await reader.close();
    socket.destroy();
  }
}

/// HandshakeV10 advertising caching_sha2_password, protocol 41 and the
/// secure-connection capability the scramble part 2 requires.
Uint8List _handshakePayload() {
  final p = BytesBuilder();
  p.addByte(10); // protocol version
  p.add(utf8.encode('8.4.5')); // server version
  p.addByte(0);
  p.add(Uint8List.fromList([1, 0, 0, 0])); // connection id
  p.add(kScramble.sublist(0, 8)); // auth-plugin-data-part-1
  p.addByte(0); // filler
  // Capability flags, lower 2 bytes:
  // CONNECT_WITH_DB | PROTOCOL_41 | SECURE_CONNECTION.
  p.addByte(0x08);
  p.addByte(0x82);
  p.addByte(45); // character set: utf8mb4_general_ci
  p.addByte(0x02); // status flags: AUTOCOMMIT
  p.addByte(0x00);
  // Capability flags, upper 2 bytes: PLUGIN_AUTH (0x80000).
  p.addByte(0x08);
  p.addByte(0x00);
  p.addByte(21); // auth-plugin-data length (20 bytes + NUL)
  for (var i = 0; i < 10; i++) {
    p.addByte(0); // reserved
  }
  p.add(kScramble.sublist(8, 20)); // auth-plugin-data-part-2
  p.addByte(0); // part-2 filler
  p.add(utf8.encode('caching_sha2_password'));
  p.addByte(0);
  return p.toBytes();
}

/// A minimal OK packet: header, empty affected rows, empty insert id,
/// AUTOCOMMIT status, no warnings.
List<int> _okPacket() => [0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00];

Uint8List _packet(int sequenceId, List<int> payload) {
  final p = BytesBuilder();
  p.addByte(payload.length & 0xff);
  p.addByte((payload.length >> 8) & 0xff);
  p.addByte((payload.length >> 16) & 0xff);
  p.addByte(sequenceId);
  p.add(payload);
  return p.toBytes();
}

/// Buffered packet reader over the fake server's socket.
class _PacketReader {
  _PacketReader(this._socket) {
    _subscription = _socket.listen(
      (data) {
        _buffer.addAll(data);
        _signalData();
      },
      onDone: () {
        _closed = true;
        _signalData();
      },
      onError: (_) {
        _closed = true;
        _signalData();
      },
    );
  }

  final Socket _socket;
  late final StreamSubscription<Uint8List> _subscription;
  final List<int> _buffer = [];
  bool _closed = false;
  Completer<void>? _dataWaiter;

  void _signalData() {
    final waiter = _dataWaiter;
    if (waiter != null && !waiter.isCompleted) {
      _dataWaiter = null;
      waiter.complete();
    }
  }

  Future<({int sequenceId, Uint8List payload})> readPacket() async {
    final header = await _take(4);
    final length = header[0] | (header[1] << 8) | (header[2] << 16);
    final payload = await _take(length);
    return (sequenceId: header[3], payload: payload);
  }

  Future<Uint8List> _take(int length) async {
    while (_buffer.length < length) {
      if (_closed) {
        throw StateError(
          'Server socket closed with ${_buffer.length} of $length bytes buffered',
        );
      }
      final waiter = Completer<void>();
      _dataWaiter = waiter;
      await waiter.future;
    }
    final out = Uint8List.fromList(_buffer.sublist(0, length));
    _buffer.removeRange(0, length);
    return out;
  }

  /// Reads packets until the client closes its side of the socket.
  Future<void> drain() async {
    try {
      while (true) {
        await readPacket();
      }
    } catch (_) {
      // The socket closing mid-read ends the drain.
    }
  }

  /// Cancels the socket subscription — the serving functions call this in
  /// their teardown so the reader never holds the stream open.
  Future<void> close() => _subscription.cancel();
}

/// RSAES-OAEP with SHA-1 decryption — the mirror of the library's
/// rsaEncryptOaepSha1, so the test can prove what the client encrypted.
Uint8List _rsaDecryptOaepSha1(Uint8List ciphertext) {
  const hashLength = 20; // SHA-1
  final keyBytes = (kModulus.bitLength + 7) >> 3;
  final m = _bytesToBigInt(ciphertext).modPow(kPrivateExponent, kModulus);
  final em = _bigIntToBytes(m, keyBytes);
  expect(em[0], 0);
  final maskedSeed = em.sublist(1, 1 + hashLength);
  final maskedDb = em.sublist(1 + hashLength);
  final seed = _xorBytes(maskedSeed, _mgf1Sha1(maskedDb, hashLength));
  final db = _xorBytes(maskedDb, _mgf1Sha1(seed, keyBytes - hashLength - 1));
  // DB = lHash || PS || 0x01 || M — PS is the zero padding.
  var separator = hashLength;
  while (db[separator] == 0) {
    separator++;
  }
  expect(db[separator], 1);
  return db.sublist(separator + 1);
}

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

BigInt _bytesToBigInt(Uint8List bytes) {
  var result = BigInt.zero;
  for (final byte in bytes) {
    result = (result << 8) | BigInt.from(byte);
  }
  return result;
}

Uint8List _bigIntToBytes(BigInt value, int length) {
  final out = Uint8List(length);
  var v = value;
  final mask = BigInt.from(0xff);
  for (var i = length - 1; i >= 0; i--) {
    out[i] = (v & mask).toInt();
    v = v >> 8;
  }
  return out;
}
