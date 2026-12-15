import bcrypt from "bcrypt";
import { generateApiKey, hashApiKey, verifyApiKey } from "../../utils/hash";
import { ZeroTrustAuth } from "../../infrastructure/security/ZeroTrustAuth";
import { UserRole } from "../../domain/entities/User";

jest.mock("../../db", () => ({
  query: jest.fn(),
}));
jest.mock("../../config", () => ({
  config: {
    jwt: {
      secret: "test-jwt-secret-with-more-than-32-bytes-of-entropy-123456",
      refreshSecret: "test-jwt-refresh-secret-with-more-than-32-bytes-of-entropy",
    },
    logging: { level: "error", samplingRate: 1 },
    nodeEnv: "test",
  },
}));

describe("HMAC-SHA384 fast API keys and ZeroTrustAuth JTI revocation", () => {
  afterEach(() => {
    ZeroTrustAuth.registerTokenRevocationChecker(null);
  });

  it("hashes new API keys with keyed HMAC-SHA384 and verifies legacy bcrypt hashes", async () => {
    const { key } = generateApiKey();
    const fastHash = await hashApiKey(key);
    expect(fastHash.startsWith("hmac-sha384:")).toBe(true);
    expect(await verifyApiKey(key, fastHash)).toBe(true);
    expect(await verifyApiKey(`${key}x`, fastHash)).toBe(false);

    // Backward-compatible verification of existing bcrypt-hashed API keys
    const legacyBcrypt = await bcrypt.hash(key, 4);
    expect(await verifyApiKey(key, legacyBcrypt)).toBe(true);
    expect(await verifyApiKey("rk_wrong", legacyBcrypt)).toBe(false);
  });

  it("signs HS512 access tokens with JTI and rejects revoked JTIs", () => {
    const token = ZeroTrustAuth.generateAccessToken(
      { id: "usr_1", tenantId: "tenant_1", role: UserRole.ADMIN } as never,
      ["read:runs"]
    );
    const verified = ZeroTrustAuth.verifyAccessToken(token);
    expect(verified.userId).toBe("usr_1");
    expect(verified.jti).toBeTruthy();

    ZeroTrustAuth.revokeAccessToken(verified.jti, verified.exp);
    expect(() => ZeroTrustAuth.verifyAccessToken(token)).toThrow(/revoked/);
  });

  it("supports external distributed revocation checkers", () => {
    const token = ZeroTrustAuth.generateAccessToken(
      { id: "usr_2", tenantId: "tenant_2", role: UserRole.VIEWER } as never,
      []
    );
    const decoded = ZeroTrustAuth.verifyAccessToken(token);
    ZeroTrustAuth.registerTokenRevocationChecker((jti) => jti === decoded.jti);
    expect(() => ZeroTrustAuth.verifyAccessToken(token)).toThrow(/revoked/);
  });
});
