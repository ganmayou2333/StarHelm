import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ErrorCode, fail } from './errors.js';

/**
 * 虚拟组织（Issue #12）：本地单用户实例中的角色呈现——谁负责、谁执行、谁验收。
 *
 * 组织关系是**呈现层**：它与一次任务实际发生的流程分开。调整角色绑定不授予任何
 * 底层执行权限——真实执行仍由任务审批与隔离闸门控制。没有团队账户、多租户或
 * 企业角色授权模型。
 */

export const ORG_ROLE_KINDS = ['coordination', 'execution', 'verification', 'review', 'custom'] as const;
export type OrgRoleKind = (typeof ORG_ROLE_KINDS)[number];

export interface OrgRole {
  /** 稳定 ID，如 helm / engineering / testing / review。 */
  id: string;
  title: string;
  kind: OrgRoleKind;
  /** 可选代理绑定（展示用）；null 表示未绑定。绑定不授予权限。 */
  agent: string | null;
  /** 角色适用的任务类型。 */
  taskTypes: string[];
  /** 审批要求（如：执行前需人工确认任务单）。 */
  approvalRequirement: string;
  /** 交付责任。 */
  responsibilities: string[];
}

export interface OrgGroup {
  id: string;
  name: string;
  roles: string[];
}

export interface Organization {
  schemaVersion: 1;
  name: string;
  /** 本地单用户；不引入多租户。 */
  singleUser: string;
  groups: OrgGroup[];
  roles: OrgRole[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/iu;

function orgError(message: string, details: Record<string, unknown> = {}): never {
  return fail(ErrorCode.InvalidInput, message, details);
}

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    orgError(`org field "${field}" must match ${ID_PATTERN}`, { field, value });
  }
  return value;
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string' || !item.trim())) {
    orgError(`org field "${field}" must be a non-empty array of strings`, { field });
  }
  return (value as string[]).map((item) => item.trim());
}

function parseRole(raw: unknown): OrgRole {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    orgError('org role must be an object');
  }
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  if (typeof kind !== 'string' || !(ORG_ROLE_KINDS as readonly string[]).includes(kind)) {
    orgError(`org role kind must be one of ${ORG_ROLE_KINDS.join(', ')}`, { kind });
  }
  const agent = input.agent;
  if (agent !== undefined && agent !== null && (typeof agent !== 'string' || !agent.trim())) {
    orgError('org role agent must be a non-empty string or null', { agent });
  }
  return {
    id: requireId(input.id, 'role.id'),
    title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : orgError('org role title must be a non-empty string'),
    kind: kind as OrgRoleKind,
    agent: agent === undefined || agent === null ? null : (agent as string).trim(),
    taskTypes: stringList(input.taskTypes, 'role.taskTypes'),
    approvalRequirement: typeof input.approvalRequirement === 'string' && input.approvalRequirement.trim()
      ? input.approvalRequirement.trim()
      : orgError('org role approvalRequirement must be a non-empty string'),
    responsibilities: stringList(input.responsibilities, 'role.responsibilities'),
  };
}

export function normalizeOrganization(raw: unknown): Organization {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    orgError('organization must be a JSON object');
  }
  const input = raw as Record<string, unknown>;
  if (input.schemaVersion !== 1) orgError('organization schemaVersion must be 1');
  if (typeof input.name !== 'string' || !input.name.trim()) orgError('organization name must be a non-empty string');
  if (typeof input.singleUser !== 'string' || !input.singleUser.trim()) {
    orgError('organization singleUser must be a non-empty string');
  }
  if (!Array.isArray(input.roles) || input.roles.length === 0) orgError('organization roles must be a non-empty array');
  const roles = input.roles.map(parseRole);
  const seen = new Set<string>();
  for (const role of roles) {
    if (seen.has(role.id)) orgError(`duplicate org role id "${role.id}"`, { id: role.id });
    seen.add(role.id);
  }
  const groups: OrgGroup[] = [];
  if (input.groups !== undefined) {
    if (!Array.isArray(input.groups)) orgError('organization groups must be an array');
    for (const rawGroup of input.groups) {
      if (rawGroup === null || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) {
        orgError('org group must be an object');
      }
      const group = rawGroup as Record<string, unknown>;
      const id = requireId(group.id, 'group.id');
      const groupRoles = stringList(group.roles, 'group.roles');
      for (const roleId of groupRoles) {
        if (!seen.has(roleId)) orgError(`org group "${id}" references unknown role "${roleId}"`, { id, roleId });
      }
      groups.push({
        id,
        name: typeof group.name === 'string' && group.name.trim() ? group.name.trim() : orgError('org group name must be a non-empty string'),
        roles: groupRoles,
      });
    }
    const groupIds = new Set(groups.map((group) => group.id));
    if (groupIds.size !== groups.length) orgError('duplicate org group id');
  }
  return {
    schemaVersion: 1,
    name: input.name.trim(),
    singleUser: input.singleUser.trim(),
    groups,
    roles,
  };
}

/** 验收 ② 的内置示例：Helm 协调与工程、测试、审阅分工。 */
export function exampleOrganization(): Organization {
  return normalizeOrganization({
    schemaVersion: 1,
    name: 'StarHelm 示例组织（本地单用户）',
    singleUser: 'local-user',
    roles: [
      {
        id: 'helm',
        title: 'Helm 协调',
        kind: 'coordination',
        agent: null,
        taskTypes: ['拟单（任务单）', 'Helm 验收'],
        approvalRequirement: '每次执行前需人工确认任务单；验收不替代人工审阅',
        responsibilities: ['依据目标拟定任务单', '依据正式检查证据给出验收意见'],
      },
      {
        id: 'engineering',
        title: '工程执行',
        kind: 'execution',
        agent: null,
        taskTypes: ['代码改动'],
        approvalRequirement: '绑定人工批准的任务单；经隔离闸门启动',
        responsibilities: ['在任务 worktree 内完成改动', '不提交、不推送、不合入'],
      },
      {
        id: 'testing',
        title: '测试执行',
        kind: 'verification',
        agent: null,
        taskTypes: ['正式检查'],
        approvalRequirement: '由 StarHelm 独立运行；代理自述不作为证据',
        responsibilities: ['运行正式检查并保存退出码、耗时、日志与 SHA-256'],
      },
      {
        id: 'review',
        title: '人工审阅',
        kind: 'review',
        agent: null,
        taskTypes: ['交付审阅'],
        approvalRequirement: '人工审阅决定是否接受交付；与执行前的人工确认是两件事',
        responsibilities: ['审阅最终改动与报告，决定接受或退回'],
      },
    ],
    groups: [{ id: 'delivery', name: '交付线', roles: ['helm', 'engineering', 'testing', 'review'] }],
  });
}

export class OrgStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'org.json');
  }

  get path(): string {
    return this.filePath;
  }

  load(): Organization | null {
    if (!existsSync(this.filePath)) return null;
    try {
      return normalizeOrganization(JSON.parse(readFileSync(this.filePath, 'utf8')));
    } catch (error) {
      return fail(ErrorCode.InvalidInput, `stored organization is invalid: ${path.basename(this.filePath)}`, {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }

  save(organization: Organization): void {
    const json = JSON.stringify(organization, null, 2);
    const temporary = `${this.filePath}.tmp`;
    writeFileSync(temporary, json, 'utf8');
    renameSync(temporary, this.filePath);
  }
}
