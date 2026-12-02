import crypto from "node:crypto";

const PROTOCOL_NAME = Buffer.from("Noise_XX_25519_AESGCM_SHA256", "ascii");
const HASHLEN = 32;
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export interface X25519Keypair {
  privateKey: Buffer; // 32 bytes
  publicKey: Buffer; // 32 bytes
}

export function generateX25519Keypair(privateBytes?: Buffer): X25519Keypair {
  if (privateBytes) {
    if (privateBytes.length !== 32) {
      throw new Error(`Expected 32-byte X25519 private key, got ${privateBytes.length}`);
    }
    const privKeyObj = crypto.createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, privateBytes]),
      format: "der",
      type: "pkcs8",
    });
    const pubKeyObj = crypto.createPublicKey(privKeyObj);
    const pubDer = pubKeyObj.export({ format: "der", type: "spki" });
    return {
      privateKey: Buffer.from(privateBytes),
      publicKey: Buffer.from(pubDer.subarray(pubDer.length - 32)),
    };
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync("x25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    privateKey: Buffer.from(privDer.subarray(privDer.length - 32)),
    publicKey: Buffer.from(pubDer.subarray(pubDer.length - 32)),
  };
}

function dhX25519(privateBytes: Buffer, publicBytes: Buffer): Buffer {
  if (privateBytes.length !== 32 || publicBytes.length !== 32) {
    throw new Error("X25519 keys must be 32 bytes");
  }
  const privKey = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, privateBytes]),
    format: "der",
    type: "pkcs8",
  });
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, publicBytes]),
    format: "der",
    type: "spki",
  });
  return crypto.diffieHellman({ privateKey: privKey, publicKey: pubKey });
}

function sha256(data: Buffer): Buffer {
  return crypto.createHash("sha256").update(data).digest();
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function hkdf2(chainingKey: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const tempKey = hmacSha256(chainingKey, ikm);
  const out1 = hmacSha256(tempKey, Buffer.from([0x01]));
  const out2 = hmacSha256(tempKey, Buffer.concat([out1, Buffer.from([0x02])]));
  return [out1, out2];
}

function makeAesGcmNonce(n: bigint): Buffer {
  const nonce = Buffer.alloc(12);
  // Noise AESGCM uses 4 zero bytes + 64-bit big-endian counter
  nonce.writeBigUInt64BE(n, 4);
  return nonce;
}

export class NoiseCipherState {
  private key: Buffer | null = null;
  private n = 0n;

  initializeKey(key: Buffer | null): void {
    this.key = key ? Buffer.from(key) : null;
    this.n = 0n;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  encryptWithAd(ad: Buffer, plaintext: Buffer): Buffer {
    if (!this.key) {
      return Buffer.from(plaintext);
    }
    if (this.n === 0xffffffffffffffffn) {
      throw new Error("Noise cipher nonce overflow");
    }
    const nonce = makeAesGcmNonce(this.n);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, nonce);
    if (ad.length > 0) {
      cipher.setAAD(ad);
    }
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.n += 1n;
    return Buffer.concat([ct, tag]);
  }

  decryptWithAd(ad: Buffer, ciphertext: Buffer): Buffer {
    if (!this.key) {
      return Buffer.from(ciphertext);
    }
    if (this.n === 0xffffffffffffffffn) {
      throw new Error("Noise cipher nonce overflow");
    }
    if (ciphertext.length < 16) {
      throw new Error("Noise AESGCM ciphertext shorter than 16-byte auth tag");
    }
    const nonce = makeAesGcmNonce(this.n);
    const data = ciphertext.subarray(0, ciphertext.length - 16);
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, nonce);
    if (ad.length > 0) {
      decipher.setAAD(ad);
    }
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(data), decipher.final()]);
    this.n += 1n;
    return pt;
  }
}

class SymmetricState {
  private cipher = new NoiseCipherState();
  private ck: Buffer;
  private h: Buffer;

  constructor(protocolName = PROTOCOL_NAME) {
    if (protocolName.length <= HASHLEN) {
      this.h = Buffer.alloc(HASHLEN);
      protocolName.copy(this.h, 0);
    } else {
      this.h = sha256(protocolName);
    }
    this.ck = Buffer.from(this.h);
  }

  mixKey(ikm: Buffer): void {
    const [nextCk, tempK] = hkdf2(this.ck, ikm);
    this.ck = nextCk;
    this.cipher.initializeKey(tempK);
  }

  mixHash(data: Buffer): void {
    this.h = sha256(Buffer.concat([this.h, data]));
  }

  encryptAndHash(plaintext: Buffer): Buffer {
    const out = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(out);
    return out;
  }

  decryptAndHash(ciphertext: Buffer): Buffer {
    const pt = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split(): [NoiseCipherState, NoiseCipherState] {
    const [k1, k2] = hkdf2(this.ck, Buffer.alloc(0));
    const c1 = new NoiseCipherState();
    const c2 = new NoiseCipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    return [c1, c2];
  }
}

export class NoiseXXSession {
  private readonly symmetric = new SymmetricState(PROTOCOL_NAME);
  private readonly initiator: boolean;
  private readonly s: X25519Keypair;
  private e: X25519Keypair | null = null;
  private rs: Buffer | null = null;
  private re: Buffer | null = null;
  private step = 0;

  private sendCipher: NoiseCipherState | null = null;
  private recvCipher: NoiseCipherState | null = null;

  constructor(options: {
    initiator: boolean;
    staticKeypair?: X25519Keypair;
    prologue?: Buffer;
  }) {
    this.initiator = options.initiator;
    this.s = options.staticKeypair ?? generateX25519Keypair();
    this.symmetric.mixHash(options.prologue ?? Buffer.alloc(0));
  }

  get handshakeFinished(): boolean {
    return this.sendCipher !== null && this.recvCipher !== null;
  }

  get remoteStaticPublicKey(): Buffer | null {
    return this.rs ? Buffer.from(this.rs) : null;
  }

  writeMessage(payload: Buffer = Buffer.alloc(0)): Buffer {
    if (this.handshakeFinished) {
      throw new Error("Handshake already finished; use encrypt()");
    }
    if (this.initiator) {
      if (this.step === 0) {
        // -> e
        this.e = generateX25519Keypair();
        this.symmetric.mixHash(this.e.publicKey);
        const encPayload = this.symmetric.encryptAndHash(payload);
        this.step = 1;
        return Buffer.concat([this.e.publicKey, encPayload]);
      }
      if (this.step === 2) {
        // -> s, se
        if (!this.re) throw new Error("Missing remote ephemeral key");
        const encS = this.symmetric.encryptAndHash(this.s.publicKey);
        this.symmetric.mixKey(dhX25519(this.s.privateKey, this.re));
        const encPayload = this.symmetric.encryptAndHash(payload);
        const [c1, c2] = this.symmetric.split();
        this.sendCipher = c1;
        this.recvCipher = c2;
        this.step = 3;
        return Buffer.concat([encS, encPayload]);
      }
      throw new Error(`Invalid initiator write state at step ${this.step}`);
    } else {
      if (this.step === 1) {
        // <- e, ee, s, es
        if (!this.re) throw new Error("Missing initiator ephemeral key");
        this.e = generateX25519Keypair();
        this.symmetric.mixHash(this.e.publicKey);
        this.symmetric.mixKey(dhX25519(this.e.privateKey, this.re));
        const encS = this.symmetric.encryptAndHash(this.s.publicKey);
        this.symmetric.mixKey(dhX25519(this.s.privateKey, this.re));
        const encPayload = this.symmetric.encryptAndHash(payload);
        this.step = 2;
        return Buffer.concat([this.e.publicKey, encS, encPayload]);
      }
      throw new Error(`Invalid responder write state at step ${this.step}`);
    }
  }

  readMessage(message: Buffer): Buffer {
    if (this.handshakeFinished) {
      throw new Error("Handshake already finished; use decrypt()");
    }
    if (this.initiator) {
      if (this.step === 1) {
        // <- e, ee, s, es
        if (!this.e) throw new Error("Missing initiator ephemeral key");
        if (message.length < 32 + 48) {
          throw new Error(`Noise XX msg2 too short: ${message.length} bytes`);
        }
        this.re = Buffer.from(message.subarray(0, 32));
        this.symmetric.mixHash(this.re);
        this.symmetric.mixKey(dhX25519(this.e.privateKey, this.re));
        this.rs = this.symmetric.decryptAndHash(message.subarray(32, 80));
        this.symmetric.mixKey(dhX25519(this.e.privateKey, this.rs));
        const payload = this.symmetric.decryptAndHash(message.subarray(80));
        this.step = 2;
        return payload;
      }
      throw new Error(`Invalid initiator read state at step ${this.step}`);
    } else {
      if (this.step === 0) {
        // -> e
        if (message.length < 32) {
          throw new Error(`Noise XX msg1 too short: ${message.length} bytes`);
        }
        this.re = Buffer.from(message.subarray(0, 32));
        this.symmetric.mixHash(this.re);
        const payload = this.symmetric.decryptAndHash(message.subarray(32));
        this.step = 1;
        return payload;
      }
      if (this.step === 2) {
        // -> s, se
        if (!this.e) throw new Error("Missing responder ephemeral key");
        if (message.length < 48) {
          throw new Error(`Noise XX msg3 too short: ${message.length} bytes`);
        }
        this.rs = this.symmetric.decryptAndHash(message.subarray(0, 48));
        this.symmetric.mixKey(dhX25519(this.e.privateKey, this.rs));
        const payload = this.symmetric.decryptAndHash(message.subarray(48));
        const [c1, c2] = this.symmetric.split();
        this.recvCipher = c1;
        this.sendCipher = c2;
        this.step = 3;
        return payload;
      }
      throw new Error(`Invalid responder read state at step ${this.step}`);
    }
  }

  encrypt(plaintext: Buffer): Buffer {
    if (!this.sendCipher) {
      throw new Error("Noise handshake not completed");
    }
    return this.sendCipher.encryptWithAd(Buffer.alloc(0), plaintext);
  }

  decrypt(ciphertext: Buffer): Buffer {
    if (!this.recvCipher) {
      throw new Error("Noise handshake not completed");
    }
    return this.recvCipher.decryptWithAd(Buffer.alloc(0), ciphertext);
  }
}
