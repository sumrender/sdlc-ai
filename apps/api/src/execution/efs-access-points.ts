import {
  CreateAccessPointCommand,
  DeleteAccessPointCommand,
  EFSClient,
} from "@aws-sdk/client-efs";
import { eq } from "drizzle-orm";
import { organizations } from "../db/schema.js";
import type { DbScope } from "../db/tenant.js";
import { SandboxError } from "../errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Minimal injectable EFS client surface so unit tests need no AWS mocking library. */
export interface EfsClientLike {
  send<T>(command: object): Promise<T>;
}

export interface EfsAccessPointManagerOptions {
  fileSystemId: string;
  region: string;
  dbScope: DbScope;
  client?: EfsClientLike;
}

interface CreateAccessPointResultLike {
  AccessPointId?: string;
}

interface EfsErrorLike {
  name?: string;
  $metadata?: { httpStatusCode?: number };
}

function isAccessPointNotFoundError(err: unknown): boolean {
  if (typeof err === "object" && err !== null) {
    const typed = err as EfsErrorLike;
    if (typed.name === "AccessPointNotFound" || typed.$metadata?.httpStatusCode === 404) {
      return true;
    }
  }
  return err instanceof Error && /AccessPointNotFound/i.test(err.message);
}

/**
 * Provisions and caches one Amazon EFS Access Point per Organization so Fargate
 * worker containers are POSIX-chrooted into `/orgs/<orgId>`.
 */
export class EfsAccessPointManager {
  private readonly fileSystemId: string;
  private readonly dbScope: DbScope;
  private readonly client: EfsClientLike;

  constructor(options: EfsAccessPointManagerOptions) {
    this.fileSystemId = options.fileSystemId;
    this.dbScope = options.dbScope;
    this.client =
      options.client ?? (new EFSClient({ region: options.region }) as unknown as EfsClientLike);
  }

  async ensureOrgAccessPoint(orgId: string): Promise<string> {
    if (!UUID_RE.test(orgId)) {
      throw new SandboxError(`Invalid organization ID "${orgId}" for EFS access point`);
    }

    const [orgRow] = await this.dbScope.system().query((tx) =>
      tx
        .select({ efsAccessPointId: organizations.efsAccessPointId })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1),
    );

    if (!orgRow) {
      throw new SandboxError(`Organization "${orgId}" not found while resolving EFS access point`);
    }
    if (orgRow.efsAccessPointId) {
      return orgRow.efsAccessPointId;
    }

    const created = await this.client.send<CreateAccessPointResultLike>(
      new CreateAccessPointCommand({
        FileSystemId: this.fileSystemId,
        ClientToken: orgId,
        PosixUser: { Uid: 1000, Gid: 1000 },
        RootDirectory: {
          Path: `/orgs/${orgId}`,
          CreationInfo: {
            OwnerUid: 1000,
            OwnerGid: 1000,
            Permissions: "0750",
          },
        },
        Tags: [
          { Key: "sdlc:managed", Value: "true" },
          { Key: "sdlc:org-id", Value: orgId },
        ],
      }),
    );

    const accessPointId = created.AccessPointId?.trim();
    if (!accessPointId) {
      throw new SandboxError(`EFS CreateAccessPoint returned no AccessPointId for org "${orgId}"`);
    }

    await this.dbScope.system().query((tx) =>
      tx
        .update(organizations)
        .set({ efsAccessPointId: accessPointId, updatedAt: new Date() })
        .where(eq(organizations.id, orgId)),
    );

    return accessPointId;
  }

  async deleteOrgAccessPoint(accessPointId: string): Promise<void> {
    if (!accessPointId) return;
    try {
      await this.client.send(
        new DeleteAccessPointCommand({
          AccessPointId: accessPointId,
        }),
      );
    } catch (err) {
      if (isAccessPointNotFoundError(err)) return;
      throw err;
    }
  }
}
