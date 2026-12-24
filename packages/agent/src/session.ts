import {
  Message,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
  type Agent,
  type JSONValue,
  type Model,
} from '@strands-agents/sdk';
import {
  errorFields,
  type BridgeConfig,
  type Display,
  type Logger,
  type Visual,
} from '@alexa-mcp-bridge/core';
import { buildAgent } from './agent/build-agent.js';
import {
  buildSystemPrompt,
  formatToolList,
  todayIn,
  type SystemPromptVars,
} from './agent/prompt.js';
import {
  HiddenArguments,
  ResultField,
  WidgetRecorder,
  askUserTool,
  callAndRecord,
  mcpTools,
  toolResultBlockContent,
} from './agent/tools.js';
import { renderPrompt } from './agent/prompt.js';
import { QuestionQueue } from './elicitation/queue.js';
import { isUnauthorized, resolveMcpAuth, type SecretResolver } from './mcp/auth.js';
import { BridgeMcpClient, type McpToolDefinition } from './mcp/client.js';
import { mcpErrorFields } from './mcp/errors.js';
import { sigV4Fetch } from './mcp/gateway.js';
import { TokenHolder } from './mcp/token.js';
import type { MemoryAdapter } from './memory/store.js';
import { TurnRun } from './turn-run.js';
import { WidgetRenderer, type ScreenRenderer } from './visual/index.js';

/**
 * One BridgeSession per container, one container per user. Holds the MCP client, the agent,
 * the question queue, and the run in progress. State names follow the table in docs/architecture.md.
 */

export type SessionState =
  'cold' | 'warming' | 'ready' | 'running' | 'overrun' | 'awaiting-answer' | 'failed';

export interface SessionIdentity {
  actorId: string;
  locale: string;
  /** The user's IANA time zone, when the frontend sent a valid one (D53). */
  timeZone?: string | undefined;
}

export interface BridgeSessionOptions {
  config: BridgeConfig;
  model: Model;
  memory: MemoryAdapter;
  logger: Logger;
  secretResolver?: SecretResolver;
  now?: () => Date;
  /** Set by the stack when features.gateway is on: the Gateway URL, called with SigV4. */
  gatewayUrl?: string;
  /** Replaces the headless-Chromium renderer used when visual.enabled is on (tests). */
  renderer?: ScreenRenderer;
}

/**
 * How a direct tool call (D57) ended. `ok` carries the result's spoken field, when it has one;
 * everything else makes the frontend fall back to its own line.
 */
export type DirectCallOutcome =
  | { kind: 'ok'; speech?: string; fallback?: string; endsSession: boolean }
  | { kind: 'unauthorized' }
  | { kind: 'failed' };

/** A tools/call may sit parked on several spoken answers; the queue enforces the per-answer timeout. */
const TOOL_CALL_TIMEOUT_MS = 10 * 60 * 1000;

export class BridgeSession {
  state: SessionState = 'cold';
  readonly queue: QuestionQueue;
  readonly logger: Logger;
  readonly config: BridgeConfig;
  readonly model: Model;
  readonly memory: MemoryAdapter;
  /** The user's account-linked token, set from every invocation (D48). */
  readonly token = new TokenHolder();
  /** Renders the server's widget for devices with a screen; only with visual.enabled (D54). */
  readonly screen?: ScreenRenderer;
  /** The run's last tool call with a widget, for the screen after the run. */
  readonly widgets = new WidgetRecorder();
  currentRun?: TurnRun;
  private mcp?: BridgeMcpClient;
  private hiddenArguments?: HiddenArguments;
  private resultField?: ResultField;
  private definitions: McpToolDefinition[] = [];
  private agent?: Agent;
  private warmup?: Promise<void>;
  private identity?: SessionIdentity;
  /** Why the last warm-up failed, for frontends that can show it (the CLI). */
  warmupError?: Error;
  /** The system prompt's inputs, kept so a lost link can rebuild it without the memory context. */
  private promptInputs?: SystemPromptVars;
  /** Set once the link was lost: this container no longer hydrates from memory (D48). */
  private forgotten = false;

  constructor(private readonly options: BridgeSessionOptions) {
    this.config = options.config;
    this.model = options.model;
    this.memory = options.memory;
    this.logger = options.logger;
    this.queue = new QuestionQueue({
      answerTimeoutMs: options.config.elicitation.answerTimeoutSeconds * 1000,
      speech: { maxChoicesSpoken: options.config.speech.maxChoicesSpoken },
      logger: options.logger,
    });
    if (options.config.visual.enabled) {
      this.screen = options.renderer ?? new WidgetRenderer({ logger: options.logger });
    }
  }

  /** Connect to the MCP server, list tools, hydrate memory. Idempotent; runs in the background. */
  startWarmup(identity: SessionIdentity): void {
    if (this.warmup) return;
    this.identity = identity;
    this.state = 'warming';
    const startedAt = Date.now();
    // The browser starts beside the MCP session; a renderer that cannot start costs the screen only.
    this.screen?.warm().catch((err: unknown) =>
      this.logger.warn('screen renderer failed to start; turns go without a visual', {
        errorName: err instanceof Error ? err.name : 'unknown',
      }),
    );
    this.warmup = this.connect(identity).then(
      () => {
        this.state = 'ready';
        this.logger.info('warm-up complete', { elapsedMs: Date.now() - startedAt });
      },
      (err: unknown) => {
        this.state = 'failed';
        this.warmupError = err instanceof Error ? err : new Error(String(err));
        this.logger.error('warm-up failed', mcpErrorFields(err));
      },
    );
  }

  /** Wait for warm-up, bounded by the caller's deadline. */
  async ready(
    identity: SessionIdentity,
    deadlineMs: number,
  ): Promise<'ready' | 'warming' | 'failed'> {
    this.startWarmup(identity);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'warming'>((resolve) => {
      timer = setTimeout(() => resolve('warming'), deadlineMs);
    });
    try {
      const outcome = await Promise.race([this.warmup as Promise<void>, timeout]);
      if (outcome === 'warming') return 'warming';
      return this.state === 'failed' ? 'failed' : 'ready';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Try warm-up again after a failure (for example the MCP server was down). */
  resetWarmup(): void {
    if (this.state !== 'failed') return;
    this.warmup = undefined;
    this.warmupError = undefined;
    this.state = 'cold';
  }

  startRun(input: string, debug: boolean): TurnRun {
    this.resultField?.begin();
    this.widgets.begin();
    const run = new TurnRun({
      agent: this.agent as Agent,
      queue: this.queue,
      input,
      ...(this.resultField ? { resultField: this.resultField } : {}),
      logger: this.logger,
      ...(debug ? { debug: { toolCalls: [], modelCalls: 0 } } : {}),
    });
    this.currentRun = run;
    this.state = 'running';
    return run;
  }

  clearRun(): void {
    this.currentRun = undefined;
    this.state = this.agent ? 'ready' : this.state;
  }

  /**
   * Call one tool directly, without the model (D57), with the same bookkeeping as the model's
   * calls (hidden arguments, result fields, widget). A successful call is added to the agent's
   * history as if the agent had made it, so the next turn knows what the user heard. Call it only
   * after `ready()` and while no run is working.
   */
  async callDirect(
    name: string,
    args: Record<string, unknown>,
    intent: string | undefined,
    timeoutMs: number,
  ): Promise<DirectCallOutcome> {
    const definition = this.definitions.find((d) => d.name === name);
    if (!this.mcp || !definition) {
      this.logger.warn('direct call to a tool the server does not list', { tool: name });
      return { kind: 'failed' };
    }
    this.resultField?.begin();
    this.widgets.begin();
    const fields = this.resultField ?? new ResultField();
    try {
      const { sent, result } = await callAndRecord(
        this.mcp,
        name,
        args,
        definition.uiResourceUri,
        {
          hidden: this.hiddenArguments,
          resultField: fields,
          widgets: this.screen ? this.widgets : undefined,
        },
        AbortSignal.timeout(Math.max(1, timeoutMs)),
      );
      if (result.isError) {
        this.logger.warn('direct tool call returned an error result', { tool: name });
        return { kind: 'failed' };
      }
      const speech = fields.value;
      this.remember(name, sent, result, intent, speech);
      const fallback = fields.fallback;
      return {
        kind: 'ok',
        ...(speech ? { speech } : {}),
        ...(fallback ? { fallback } : {}),
        endsSession: fields.endsSession,
      };
    } catch (err) {
      if (this.accountLinking && isUnauthorized(err)) {
        this.logger.warn('mcp server refused the account-linked token', { tool: name });
        return { kind: 'unauthorized' };
      }
      this.logger.warn('direct tool call failed', { tool: name, ...mcpErrorFields(err) });
      return { kind: 'failed' };
    }
  }

  /** A direct call as four history messages: the frontend's request, the call, its result, the speech. */
  private remember(
    name: string,
    input: Record<string, unknown>,
    result: Parameters<typeof toolResultBlockContent>[0],
    intent: string | undefined,
    speech: string | undefined,
  ): void {
    const messages = this.agent?.messages;
    // The history must alternate; after a run that stopped half way it may end on the user's side.
    if (!messages || messages.at(-1)?.role === 'user') return;
    const toolUseId = `direct-${Date.now().toString(36)}`;
    messages.push(
      new Message({
        role: 'user',
        content: [
          new TextBlock(renderPrompt('direct-call', { intent: intent ?? 'a request', tool: name })),
        ],
      }),
      new Message({
        role: 'assistant',
        content: [new ToolUseBlock({ name, toolUseId, input: input as JSONValue })],
      }),
      new Message({
        role: 'user',
        content: [
          new ToolResultBlock({
            toolUseId,
            status: 'success',
            content: [toolResultBlockContent(result)],
          }),
        ],
      }),
      new Message({
        role: 'assistant',
        content: [new TextBlock(speech ?? 'Done.')],
      }),
    );
  }

  /** HealthyBusy only while a run works past its deadline; a parked question stays Healthy. */
  ping(): 'Healthy' | 'HealthyBusy' {
    return this.state === 'overrun' ? 'HealthyBusy' : 'Healthy';
  }

  /** With account linking: the MCP server refused the user's token at warm-up. */
  get warmupNeedsAccountLink(): boolean {
    return this.accountLinking && isUnauthorized(this.warmupError);
  }

  get accountLinking(): boolean {
    return this.config.mcp.auth.type === 'alexaAccountLinking';
  }

  /**
   * The account link went away (an invocation without a token, or a 401). Memory is keyed by the
   * Alexa user, not the linked account, so whoever links next must not inherit this conversation:
   * drop the agent's messages and the long-term context in its system prompt, and skip hydration
   * on any later warm-up in this container. Call it only while no run is working.
   */
  forgetConversation(): void {
    this.forgotten = true;
    this.hiddenArguments?.clear();
    this.widgets.clear();
    if (this.agent) {
      this.agent.messages.splice(0);
      if (this.promptInputs) {
        this.agent.systemPrompt = buildSystemPrompt({ ...this.promptInputs, memoryContext: '' });
      }
    }
    this.logger.info('account link lost; conversation history dropped');
  }

  /**
   * The frontend reports the user's zone on every invocation (D53). When it differs from the one
   * the system prompt names (a traveller, a new Alexa session), rebuild the prompt so "today" and
   * the zone to pass to tools follow the device. Before warm-up finishes there is nothing to do:
   * connect() reads the zone from the identity.
   */
  updateTimeZone(timeZone: string | undefined): void {
    if (!timeZone || !this.promptInputs || this.promptInputs.timeZone === timeZone) return;
    this.promptInputs = {
      ...this.promptInputs,
      timeZone,
      today: todayIn(this.now(), timeZone),
    };
    if (this.agent) {
      this.agent.systemPrompt = buildSystemPrompt({
        ...this.promptInputs,
        ...(this.forgotten ? { memoryContext: '' } : {}),
      });
    }
  }

  private now(): Date {
    return (this.options.now ?? (() => new Date()))();
  }

  get serverName(): string | undefined {
    return this.mcp?.serverInfo?.name;
  }

  /**
   * The screen for the run that just finished (D54): the widget of its last tool call that had
   * one, rendered at the display's size. Undefined when there is nothing to show.
   */
  async renderScreen(display: Display): Promise<Visual | undefined> {
    const call = this.widgets.latest;
    if (!this.screen || !this.mcp || !call) return undefined;
    const html = await this.mcp.readResource(call.resourceUri);
    return this.screen.render({ html, toolInput: call.input, toolResult: call.result, display });
  }

  async close(): Promise<void> {
    this.queue.cancelAll('session closed');
    this.currentRun?.cancel();
    await this.mcp?.close();
    await this.screen?.close();
  }

  /** A tool call got a 401: end the run with the link prompt, then forget once it has stopped. */
  private onUnauthorized(): void {
    const run = this.currentRun;
    if (!run) return;
    run.requireAccountLink();
    void run.finished.then(() => this.forgetConversation());
  }

  private async connect(identity: SessionIdentity): Promise<void> {
    const { config, logger, memory } = this.options;
    // Through the Gateway the server's own auth is the Gateway's job; the agent signs with SigV4.
    const gatewayUrl = this.options.gatewayUrl;
    const auth = gatewayUrl
      ? { headers: {} }
      : await resolveMcpAuth(config, this.options.secretResolver, this.token);
    const fetch = gatewayUrl ? sigV4Fetch(config.aws.region) : auth.fetch;
    const mcp = new BridgeMcpClient({
      url: gatewayUrl ?? config.mcp.url,
      auth,
      ...(fetch ? { fetch } : {}),
      callTimeoutMs: TOOL_CALL_TIMEOUT_MS,
      onElicitation: (params) => this.queue.elicit(params),
      logger,
    });
    const [info, definitions, history, memoryContext] = await Promise.all([
      mcp.connect(),
      mcp.connect().then(() => mcp.listTools()),
      this.forgotten
        ? []
        : memory.hydrate(identity.actorId).catch((err: unknown) => {
            logger.warn('memory hydration failed; starting without history', errorFields(err));
            return [];
          }),
      this.forgotten ? '' : memory.longTermContext(identity.actorId).catch(() => ''),
    ]);
    const today = todayIn(this.now(), identity.timeZone);
    this.promptInputs = {
      serverName: info.name,
      serverInstructions: info.instructions ?? '(the server gave no instructions)',
      toolList: formatToolList(definitions),
      locale: identity.locale,
      today,
      timeZone: identity.timeZone,
      memoryContext,
      maxSentences: config.speech.maxSentences,
      maxChoicesSpoken: config.speech.maxChoicesSpoken,
      promptAddendum: config.agent.promptAddendum,
    };
    const systemPrompt = buildSystemPrompt(this.promptInputs);
    this.mcp = mcp;
    this.definitions = definitions;
    this.hiddenArguments = new HiddenArguments(config.tools.hiddenArguments);
    const { resultField, endSessionField, fallbackField } = config.speech;
    this.resultField =
      resultField || endSessionField || fallbackField
        ? new ResultField(resultField, endSessionField, fallbackField)
        : undefined;
    this.agent = buildAgent({
      model: this.model,
      tools: [
        ...mcpTools(
          definitions,
          mcp,
          logger,
          this.accountLinking ? () => this.onUnauthorized() : undefined,
          this.hiddenArguments,
          this.resultField,
          this.screen ? this.widgets : undefined,
        ),
        askUserTool(this.queue),
      ],
      systemPrompt,
      messages: history,
      debugSink: () => this.currentRun?.debug,
      logToolArguments: config.features.debug,
      logger,
    });
    logger.info('mcp session ready', {
      server: info.name,
      protocolVersion: info.protocolVersion,
      tools: definitions.map((d) => d.name),
      hydratedMessages: history.length,
    });
  }
}
