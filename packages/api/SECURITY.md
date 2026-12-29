# Security Policy

## Supported Versions and Disclosure

This package follows the [repository security policy](../../SECURITY.md). Security fixes are best effort; no LTS or supported-version window is promised.

Use the [repository security policy](../../SECURITY.md) to report API security issues privately. Do not open a public issue.

## Security Features

### Encryption

**At Rest:**

- Database: AES-256 encryption (managed by cloud provider)
- Sensitive fields: AES-256-GCM application-level encryption
- API keys: bcrypt hashing (12 rounds)

**In Transit:**

- TLS 1.3 for all API traffic
- mTLS for service-to-service communication (enterprise)
- HSTS headers enforced

### Authentication

- **JWT Access Tokens**: 15-minute expiration
- **Refresh Tokens**: 7-day expiration with rotation
- **API Keys**: Hashed with bcrypt, scoped permissions
- **MFA**: Supported for enterprise tenants

### Authorization

- Role-Based Access Control (RBAC)
- Scope-based permissions for API keys
- Row-Level Security (RLS) in database
- Least privilege principle

### Input Validation

- Zod schema validation for all inputs
- Request size limits (1 MB body, 10 MB files)
- Field length limits
- SQL injection prevention (parameterized queries)
- XSS prevention (input sanitization)

### Secrets Management

- No secrets in code or logs
- Environment variable validation at startup
- Secrets rotation support
- Encrypted secrets storage

## Supported Encryption Protocols

### TLS

- **Minimum Version**: TLS 1.2
- **Preferred**: TLS 1.3
- **Cipher Suites**:
  - TLS_AES_256_GCM_SHA384
  - TLS_CHACHA20_POLY1305_SHA256
  - TLS_AES_128_GCM_SHA256

### Encryption Algorithms

- **Symmetric**: AES-256-GCM
- **Hashing**: SHA-256, SHA-512
- **Password Hashing**: bcrypt (12 rounds), Argon2 (future)
- **JWT Signing**: HS256 (HMAC-SHA256)

## Security Best Practices

### For Developers

1. **Never commit secrets**: Use environment variables
2. **Validate all inputs**: Use Zod schemas
3. **Use parameterized queries**: Prevent SQL injection
4. **Sanitize outputs**: Prevent XSS
5. **Follow least privilege**: Grant minimum required permissions
6. **Keep dependencies updated**: Run `npm audit` regularly
7. **Review security logs**: Monitor audit logs

### For Users

1. **Use strong passwords**: Minimum 12 characters, mixed case, numbers, symbols
2. **Enable MFA**: When available
3. **Rotate API keys**: Every 90 days
4. **Use scoped API keys**: Grant minimum required permissions
5. **Monitor usage**: Review audit logs regularly
6. **Report suspicious activity**: Follow the [repository security policy](../../SECURITY.md) for private reporting.

## Security Compliance

- **SOC 2 Type II**: In progress
- **GDPR**: Compliant
- **PCI-DSS**: Not applicable (we don't store card data)
- **HIPAA**: Available for enterprise (BAA required)

## Security Updates and Disclosure

Follow the [repository security policy](../../SECURITY.md) for scope, private reporting, and best-effort response. There is no package-specific bounty, reporting channel, or patch deadline. Follow [GitHub Security Advisories](https://github.com/Hardonian/Settler/security/advisories) for published advisories.

## Security Changelog

See [CHANGELOG.md](./CHANGELOG.md) for security-related changes.
