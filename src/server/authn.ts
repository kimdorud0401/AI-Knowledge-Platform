import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { config } from './config.js';
import { principalFromRequest } from './authz.js';
import type { Principal, SecurityLabel } from '../shared/types.js';
import { getLocalPrincipal } from './local-auth.js';
import { assertTenantActive } from './tenant-access.js';
import { authenticateAgentToken } from './agent-auth.js';

function activePrincipal(principal: Principal): Principal {
  try { assertTenantActive(principal.tenantId); }
  catch { throw new AuthenticationError('TENANT_INACTIVE', '사용할 수 없는 테넌트입니다.'); }
  return principal;
}

const jwksSets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function stringArray(claim: unknown): string[] {
  if (Array.isArray(claim)) return claim.map(String);
  if (typeof claim === 'string') return claim.split(/[ ,]/).filter(Boolean);
  return [];
}

function principalFromClaims(payload: JWTPayload): Principal {
  const tenantId = String(payload.tenant_id || payload.tid || '');
  const principalId = String(payload.sub || '');
  if (!tenantId || !principalId) throw new AuthenticationError('TOKEN_CLAIMS_INVALID', 'Token에 tenant_id와 sub claim이 필요합니다.');
  const clearance = String(payload.clearance || 'internal') as SecurityLabel;
  return {
    tenantId,
    principalId,
    displayName: String(payload.name || payload.preferred_username || principalId),
    roles: stringArray(payload.roles),
    collectionIds: stringArray(payload.collection_ids),
    projectIds: stringArray(payload.project_ids),
    clearance: ['public', 'internal', 'confidential', 'restricted'].includes(clearance) ? clearance : 'internal',
    locale: String(payload.locale || 'ko-KR'),
  };
}

export async function authenticate(req: Request): Promise<Principal> {
  const authorization = req.header('authorization');
  if (authorization?.startsWith('Bearer paikp_')) return activePrincipal(authenticateAgentToken(authorization.slice(7)));
  if (config.authMode === 'demo') return activePrincipal(principalFromRequest(req));
  if (config.authMode === 'local') {
    if (authorization) throw new AuthenticationError('TOKEN_INVALID', '유효한 Agent access token이 필요합니다.');
    const rawToken = req.headers.cookie?.split(';').map((part) => part.trim())
      .find((part) => part.startsWith('paikp_session='))?.slice('paikp_session='.length) || '';
    let token = rawToken;
    try { token = decodeURIComponent(rawToken); } catch { token = ''; }
    const principal = getLocalPrincipal(token);
    if (!principal) throw new AuthenticationError('AUTHENTICATION_REQUIRED', '이메일 계정으로 로그인하세요.');
    return activePrincipal(principal);
  }
  if (config.authMode !== 'oidc') throw new AuthenticationError('AUTH_MODE_INVALID', '지원하지 않는 인증 모드입니다.');
  if (!authorization?.startsWith('Bearer ')) throw new AuthenticationError('AUTHENTICATION_REQUIRED', 'Bearer access token이 필요합니다.');
  if (!config.oidcIssuer || !config.oidcJwksUri) throw new AuthenticationError('OIDC_NOT_CONFIGURED', 'OIDC issuer와 JWKS URI를 설정하세요.');
  let jwks = jwksSets.get(config.oidcJwksUri);
  if (!jwks) { jwks = createRemoteJWKSet(new URL(config.oidcJwksUri)); jwksSets.set(config.oidcJwksUri, jwks); }
  try {
    const verified = await jwtVerify(authorization.slice(7), jwks, { issuer: config.oidcIssuer, audience: config.oidcAudience });
    return activePrincipal(principalFromClaims(verified.payload));
  } catch {
    throw new AuthenticationError('TOKEN_INVALID', 'Access token 검증에 실패했습니다.');
  }
}

export class AuthenticationError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
