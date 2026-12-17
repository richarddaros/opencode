import { describe, expect } from "bun:test"
import { AI, AIError, FinishDetails, Message, TextPart, type TextResponse } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Permission } from "@opencode/core/permission"
import { PermissionDecisionsStore } from "@opencode/core/permission/decisions-store"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { PermissionValidator } from "@opencode/core/permission/validator"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Document, Info as ConfigInfo } from "@opencode/schema/config"
import { ConfigPolicy } from "@opencode/schema/config/policy"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { languageModel } from "../../ai/test/lib/model"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const current = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("/project") })),
)
const configTest = Config.testLayer()
const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionStore.node,
        PermissionSaved.node,
        PluginHooks.node,
        Agent.node,
        Permission.node,
      ]),
      [Location.node.replace(current), Config.node.replace(configTest)],
    ),
    configTest,
  ),
)

const decodeConfig = Schema.decodeUnknownSync(ConfigInfo)
const setPolicies = (...policies: ConfigPolicy.Info[]) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries(
      policies.length ? [new Document({ type: "document", info: decodeConfig({ policies }) })] : [],
    )
  })

function setup(sessionID: Session.ID, rules: Permission.Ruleset = [{ action: "*", resource: "*", effect: "ask" }]) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const agents = yield* Agent.Service

    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "test-slug",
        directory: AbsolutePath.make("/project"),
        title: "Test Session",
        version: "1.0",
        agent: Agent.ID.make("test"),
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)

    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("test"), (agent) => {
        agent.permissions = [...rules]
      }),
    )
  })
}

describe("Permission with validator interception", () => {
  it.effect("auto-allows when validator returns allow verdict", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const sessionID = Session.ID.make("ses_auto_allow")

      yield* setup(sessionID)

      if (permissions.registerValidator) {
        yield* permissions.registerValidator((input) =>
          Effect.succeed(input.action === "bash" && input.resources.includes("ls") ? { verdict: "allow" } : undefined),
        )
      }

      yield* permissions.assert({
        sessionID,
        action: "bash",
        resources: ["ls"],
      })

      const pending = yield* permissions.list()
      expect(pending.length).toBe(0)
    }),
  )

  it.effect("rejects with CorrectedError when validator returns deny verdict", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const sessionID = Session.ID.make("ses_auto_deny")

      yield* setup(sessionID)

      if (permissions.registerValidator) {
        yield* permissions.registerValidator((input) =>
          input.resources.includes("rm -rf /")
            ? Effect.fail(new Permission.CorrectedError({ feedback: "Deleting root is not allowed" }))
            : Effect.succeed(undefined),
        )
      }

      const result = yield* permissions
        .assert({
          sessionID,
          action: "bash",
          resources: ["rm -rf /"],
        })
        .pipe(
          Effect.flip,
          Effect.catch((err) => Effect.succeed(err)),
        )

      expect(result).toBeInstanceOf(Permission.CorrectedError)
      if (result instanceof Permission.CorrectedError) {
        expect(result.feedback).toBe("Deleting root is not allowed")
      }
    }),
  )

  it.effect("bypasses LLM validator when ManagedPolicy requires explicit human approval", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const sessionID = Session.ID.make("ses_required_policy")

      yield* setup(sessionID, [{ action: "*", resource: "*", effect: "allow" }])
      yield* setPolicies({ action: "experimental.tool.auto", resource: "shell:git push *", effect: "deny" })

      let validatorCalls = 0
      if (permissions.registerValidator) {
        yield* permissions.registerValidator(() =>
          Effect.sync(() => {
            validatorCalls += 1
            return { verdict: "allow" as const }
          }),
        )
      }

      const fiber = yield* permissions
        .assert({
          sessionID,
          action: "shell",
          resources: ["git push origin main"],
        })
        .pipe(Effect.forkChild)

      yield* Effect.yieldNow
      const pending = yield* permissions.forSession(sessionID)
      expect(validatorCalls).toBe(0)
      expect(pending).toHaveLength(1)
      expect(pending[0]?.metadata?.required).toBe(true)

      yield* permissions.reply({ requestID: pending[0]!.id, reply: "once" })
      yield* Fiber.join(fiber)
    }),
  )

  it.effect("asks the human directly when an evaluate hook gives a reason, and validates when it gives none", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const saved = yield* PermissionSaved.Service
      const hooks = yield* PluginHooks.Service
      const sessionID = Session.ID.make("ses_hook_message")

      yield* setup(sessionID, [{ action: "*", resource: "*", effect: "allow" }])
      // A saved "always" must not settle a request the hook sends back to the human.
      yield* saved.add({ projectID: Project.ID.global, action: "shell", resources: ["terraform *"] })
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.sync(() => {
          event.effect = "ask"
          if (event.resources[0]?.startsWith("terraform")) event.message = "Confirme: terraform apply."
        }),
      )

      const validated: string[] = []
      if (permissions.registerValidator) {
        yield* permissions.registerValidator((input) =>
          Effect.sync(() => {
            validated.push(...input.resources)
            return { verdict: "allow" as const }
          }),
        )
      }

      yield* permissions.assert({ sessionID, action: "shell", resources: ["git clean -fdx"] })
      expect(validated).toEqual(["git clean -fdx"])

      const fiber = yield* permissions
        .assert({ sessionID, action: "shell", resources: ["terraform apply"], save: ["terraform *"] })
        .pipe(Effect.forkChild)
      yield* Effect.yieldNow
      const pending = yield* permissions.forSession(sessionID)
      expect(validated).toEqual(["git clean -fdx"])
      expect(pending.map((item) => item.message)).toEqual(["Confirme: terraform apply."])
      // `required` is what keeps clients in auto mode from answering for the human, and drops "Allow always".
      expect(pending[0]?.metadata?.required).toBe(true)
      expect(pending[0]?.save).toBeUndefined()

      yield* permissions.reply({ requestID: pending[0]!.id, reply: "once" })
      yield* Fiber.join(fiber)
    }),
  )

  it.effect("cancels in-flight validator on fiber interruption without leaving a pending ask", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const sessionID = Session.ID.make("ses_interrupt_validator")
      const started = yield* Deferred.make<void>()
      const never = yield* Deferred.make<void>()

      yield* setup(sessionID)

      if (permissions.registerValidator) {
        yield* permissions.registerValidator(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(never)
            return { verdict: "allow" as const }
          }),
        )
      }

      const fiber = yield* permissions
        .assert({
          sessionID,
          action: "bash",
          resources: ["sleep 10"],
        })
        .pipe(Effect.forkChild)

      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      expect(yield* permissions.forSession(sessionID)).toHaveLength(0)
    }),
  )
})

const testModelInfo = Model.Info.make(Model.Info.default(Provider.ID.make("test-provider"), Model.ID.make("validator")))
const testLanguageModel = languageModel({
  id: "validator",
  provider: "test-provider",
  api: ChatCompletions.with({ baseURL: "https://example.invalid/v1" }),
})
const testResolvedModel = SessionRunnerModel.resolved(testLanguageModel, testModelInfo)

function textResponse(text: string): TextResponse {
  return {
    message: Message.assistant([TextPart.make(text)]),
    finish: FinishDetails.make({ reason: "stop" }),
  }
}

function buildValidatorRuntime(generate: AI.Interface["generate"]) {
  const aiLayer = Layer.effect(
    AI.Service,
    Effect.gen(function* () {
      const base = yield* AI.Service
      return { ...base, generate }
    }),
  ).pipe(Layer.provide(TestLLM.layer()))
  const modelsLayer = Layer.mock(Model.Service, {
    small: () => Effect.undefined,
    default: () => Effect.succeed(testModelInfo),
  })
  const resolverLayer = Layer.mock(ModelResolver.Service, {
    resolve: () => Effect.succeed(testResolvedModel),
    resolveModel: () => Effect.succeed(testResolvedModel),
  })
  const contextLayer = Layer.mock(SessionContext.Service, {
    resolveModel: () => Effect.succeed(testResolvedModel),
    request: {
      primary: () => Effect.die("unused"),
      compaction: () => Effect.die("unused"),
      title: () => Effect.die("unused"),
      generate: (input) =>
        Effect.succeed({
          event: {
            sessionID: input.session.id,
            agent: input.agent,
            model: input.model.ref,
            system: input.system,
            messages: input.messages,
            tools: {},
            options: {},
          },
          request: {
            model: input.model.model,
            system: input.system,
            messages: input.messages.filter((m): m is Message => true),
            tools: [],
          },
          options: {},
          retry: () => Effect.void,
          executeTool: () => Effect.die("unused"),
        }),
    },
  })

  return AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      PermissionSaved.node,
      PermissionDecisionsStore.node,
      Agent.node,
      Permission.node,
      PermissionValidator.node,
    ]),
    [
      Location.node.replace(current),
      LayerNodePlatform.aiClient.replace(aiLayer),
      Model.node.replace(modelsLayer),
      ModelResolver.node.replace(resolverLayer),
      SessionContext.node.replace(contextLayer),
    ],
  )
}

function setupValidatorAgent(sessionID: Session.ID) {
  return Effect.gen(function* () {
    yield* setup(sessionID)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("command-validator"), (agent) => {
        agent.name = Agent.Name.make("Command Validator")
        agent.mode = "primary"
        agent.hidden = true
        agent.system = "Respond ALLOW, DENY <reason>, or UNCERTAIN <reason>."
      }),
    )
  })
}

describe("PermissionValidator runtime with @opencode/ai/effect", () => {
  const responses: Array<() => Effect.Effect<TextResponse, AIError>> = []
  let active = 0
  let maxConcurrent = 0
  let llmCalls = 0

  const itRuntime = testEffect(
    buildValidatorRuntime(() =>
      Effect.gen(function* () {
        llmCalls += 1
        const next = responses.shift()
        if (!next) return textResponse("ALLOW")
        active += 1
        maxConcurrent = Math.max(maxConcurrent, active)
        return yield* next().pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active -= 1
            }),
          ),
        )
      }),
    ),
  )

  itRuntime.effect("validates ALLOW, DENY, UNCERTAIN, fallback, audits decisions, and checks health", () =>
    Effect.gen(function* () {
      const permissions = yield* Permission.Service
      const validator = yield* PermissionValidator.Service
      const store = yield* PermissionDecisionsStore.Service
      const sessionID = Session.ID.make("ses_validator_runtime")

      yield* setupValidatorAgent(sessionID)

      // ALLOW through Permission.assert -> auto-approved and persisted
      responses.push(() => Effect.succeed(textResponse("ALLOW")))
      yield* permissions.assert({
        sessionID,
        action: "bash",
        resources: ["git status"],
        metadata: { command: "git status" },
      })
      expect(yield* permissions.forSession(sessionID)).toHaveLength(0)

      // DENY -> CorrectedError with reason and persisted
      responses.push(() => Effect.succeed(textResponse("DENY Destructive command")))
      const denied = yield* permissions
        .assert({
          sessionID,
          action: "bash",
          resources: ["rm -rf /tmp/x"],
          metadata: { command: "rm -rf /tmp/x" },
        })
        .pipe(
          Effect.flip,
          Effect.catch((err) => Effect.succeed(err)),
        )
      expect(denied).toBeInstanceOf(Permission.CorrectedError)
      if (denied instanceof Permission.CorrectedError) {
        expect(denied.feedback).toBe("Destructive command")
      }

      // UNCERTAIN -> returns uncertain outcome directly
      responses.push(() => Effect.succeed(textResponse("UNCERTAIN Ambiguous target")))
      const uncertain = yield* validator.validate({
        sessionID,
        action: "bash",
        resources: ["curl example.com"],
      })
      expect(uncertain).toEqual({
        verdict: "uncertain",
        reason: "Ambiguous target",
        model: "test-provider/validator",
      })

      // Unparseable output -> fallback
      responses.push(() => Effect.succeed(textResponse("maybe")))
      const fallback = yield* validator.validate({
        sessionID,
        action: "bash",
        resources: ["echo hi"],
      })
      expect(fallback).toEqual({
        verdict: "fallback",
        reason: "invalid",
        model: "test-provider/validator",
      })

      // FIFO serialization per session
      const gate = yield* Deferred.make<void>()
      maxConcurrent = 0
      responses.push(() =>
        Effect.gen(function* () {
          yield* Deferred.await(gate)
          return textResponse("ALLOW")
        }),
      )
      responses.push(() => Effect.succeed(textResponse("ALLOW")))
      const first = yield* validator
        .validate({ sessionID, action: "bash", resources: ["ls -a"] })
        .pipe(Effect.forkChild)
      const second = yield* validator.validate({ sessionID, action: "bash", resources: ["pwd"] }).pipe(Effect.forkChild)
      yield* Effect.yieldNow
      yield* Deferred.succeed(gate, undefined)
      expect((yield* Fiber.join(first))?.verdict).toBe("allow")
      expect((yield* Fiber.join(second))?.verdict).toBe("allow")
      expect(maxConcurrent).toBe(1)

      // Payload truncation returns uncertain without calling LLM
      const callsBeforeTrunc = llmCalls
      const truncated = yield* validator.validate({
        sessionID,
        action: "bash",
        resources: ["x".repeat(400)],
      })
      expect(truncated).toEqual({
        verdict: "uncertain",
        reason: "payload truncated",
        model: "test-provider/validator",
      })
      expect(llmCalls).toBe(callsBeforeTrunc)

      // Audit rows persisted in permission_decisions
      const rows = yield* store.listBySession(sessionID)
      expect(rows.map((r) => r.verdict)).toEqual([
        "allow",
        "deny",
        "uncertain",
        "fallback",
        "allow",
        "allow",
        "uncertain",
      ])
      expect(rows.every((r) => r.model === "test-provider/validator")).toBe(true)

      // health() exercises ai.request + Message.text + proves TTL cache avoids a second LLM call
      const callsBeforeHealth = llmCalls
      responses.push(() => Effect.succeed(textResponse("ALLOW")))
      const h1 = yield* validator.health()
      const h2 = yield* validator.health()
      expect(h1).toEqual({ ok: true, model: "test-provider/validator" })
      expect(h2).toEqual(h1)
      expect(llmCalls).toBe(callsBeforeHealth + 1)
    }),
  )
})
