import { eq } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { ecsTaskDefinitions } from "../db/schema.js";

/** Persistent cache of registered ECS task definitions keyed by shape hash. */
export interface TaskDefCacheRow {
  family: string;
  arn: string;
}

export interface TaskDefCache {
  findByShapeHash(shapeHash: string): Promise<TaskDefCacheRow | null>;
  upsert(row: { shapeHash: string; family: string; arn: string }): Promise<void>;
  evict(shapeHash: string): Promise<void>;
}

export class DrizzleTaskDefCache implements TaskDefCache {
  constructor(private readonly db: Db) {}

  async findByShapeHash(shapeHash: string): Promise<TaskDefCacheRow | null> {
    const rows = await this.db
      .select({ family: ecsTaskDefinitions.family, arn: ecsTaskDefinitions.arn })
      .from(ecsTaskDefinitions)
      .where(eq(ecsTaskDefinitions.shapeHash, shapeHash))
      .limit(1);
    return rows[0] ?? null;
  }

  async upsert(row: { shapeHash: string; family: string; arn: string }): Promise<void> {
    await this.db
      .insert(ecsTaskDefinitions)
      .values({
        shapeHash: row.shapeHash,
        family: row.family,
        arn: row.arn,
      })
      .onConflictDoUpdate({
        target: ecsTaskDefinitions.shapeHash,
        set: { family: row.family, arn: row.arn, createdAt: new Date() },
      });
  }

  async evict(shapeHash: string): Promise<void> {
    await this.db.delete(ecsTaskDefinitions).where(eq(ecsTaskDefinitions.shapeHash, shapeHash));
  }
}
