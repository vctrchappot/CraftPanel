import type { z } from "zod";
import type { AssistantEmbed, AssistantRisk, AssistantToolGroup } from "@craftpanel/shared";
import type { SessionUser } from "../../auth/sessions";
import type { AppContext } from "../../context";
import type { Actor } from "../activity";

export interface ToolEnv {
  ctx: AppContext;
  user: SessionUser;
  actor: Actor;
  /** The server the user had open, used when the model leaves `server` out. */
  defaultServerId: string | null;
}

export interface PreparedCall {
  title: string;
  risk: AssistantRisk;
  run: () => Promise<unknown>;
  /** A live card the dashboard draws for this call. */
  embed?: AssistantEmbed;
}

export interface ToolDef<S extends z.ZodType = z.ZodType> {
  name: string;
  group: AssistantToolGroup;
  description: string;
  input: S;
  /** Checks access and describes the call; throws AppError when the user may not do it. */
  prepare: (input: z.output<S>, env: ToolEnv) => Promise<PreparedCall>;
}

export const tool = <S extends z.ZodType>(def: ToolDef<S>): ToolDef => def as unknown as ToolDef;
