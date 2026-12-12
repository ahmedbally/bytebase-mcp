/**
 * The connected server's version and its workspace MCP ceiling.
 *
 * Version: the unauthenticated REST route answers on older releases; newer
 * ones need a token there, so the RPC is used instead. The version picks the
 * auth mode (>= 3.22 refuses OAuth tokens on the API) and which tools exist.
 *
 * Ceiling: the workspace's MCP capability (DISABLED / READ_ONLY / READ_WRITE),
 * from GetActuatorInfo.mcpSetting, which needs no admin permission. Bytebase
 * reads it live on every MCP request, so it is cached only briefly. Releases
 * before 3.22 have no ceiling.
 */

import { BytebaseClient } from './client.js';
import { compareVersions } from './compat.js';
import { fetchWithProxy } from './http.js';

export type Ceiling = 'DISABLED' | 'READ_ONLY' | 'READ_WRITE' | 'NONE';

interface ActuatorInfo {
  version?: string;
  workspace?: string;
  mcpSetting?: { capability?: string };
}

const CEILING_TTL_MS = 30_000;

export class ServerInfo {
  version?: string;
  /** workspaces/<id> (from the actuator), for workspace-level IAM. */
  workspace?: string;
  private ceiling?: { value: Ceiling; at: number };

  constructor(
    private readonly baseUrl: string,
    private readonly client: BytebaseClient,
  ) {}

  private async actuator(): Promise<ActuatorInfo | undefined> {
    try {
      const res = await fetchWithProxy(`${this.baseUrl}/v1/actuator/info`, { redirect: 'manual' });
      if (res.ok) return (await res.json()) as ActuatorInfo;
    } catch {
      /* fall through to the authenticated RPC */
    }
    try {
      return await this.client.rpc<ActuatorInfo>('ActuatorService/GetActuatorInfo', {});
    } catch {
      return undefined;
    }
  }

  /** The workspace resource name, fetched over the authenticated RPC if needed. */
  async getWorkspace(): Promise<string | undefined> {
    if (this.workspace) return this.workspace;
    const info = await this.client.rpc<ActuatorInfo>('ActuatorService/GetActuatorInfo', {}).catch(() => undefined);
    if (info) this.remember(info);
    return this.workspace;
  }

  /** Detects the version once (and records it for version-aware calls). */
  async detect(): Promise<string | undefined> {
    if (this.version) return this.version;
    const info = await this.actuator();
    if (info?.version) {
      this.version = info.version;
      this.client.availability.version = info.version;
      this.remember(info);
    }
    return this.version;
  }

  /** Records a version learned elsewhere (e.g. the instance's MCP handshake). */
  setVersion(version: string | undefined): void {
    if (!version || this.version) return;
    this.version = version;
    this.client.availability.version = version;
  }

  /** No readable setting: none only on releases before 3.22 (which have no such setting). */
  private unreadableCeiling(): Ceiling {
    return this.version && compareVersions(this.version, '3.22.0') < 0 ? 'NONE' : 'READ_ONLY';
  }

  private remember(info: ActuatorInfo): void {
    if (info.workspace) this.workspace = info.workspace;
    const cap = info.mcpSetting?.capability;
    const value: Ceiling =
      cap === 'DISABLED' || cap === 'READ_ONLY' || cap === 'READ_WRITE' ? cap : this.unreadableCeiling();
    this.ceiling = { value, at: Date.now() };
  }

  /** The workspace MCP ceiling ('NONE' before 3.22 or when unreadable). */
  async getCeiling(): Promise<Ceiling> {
    if (this.ceiling && Date.now() - this.ceiling.at < CEILING_TTL_MS) return this.ceiling.value;
    const info = await this.actuator();
    if (info) {
      if (info.version) this.setVersion(info.version);
      this.remember(info);
    } else {
      // Fail closed: only a version known to predate the setting has no ceiling.
      this.ceiling = { value: this.ceiling?.value ?? this.unreadableCeiling(), at: Date.now() };
    }
    return this.ceiling!.value;
  }
}
