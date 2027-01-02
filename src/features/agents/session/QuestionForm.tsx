import type { AgentEntry, AgentQuestion } from "@/bindings";
import { useActiveWorkspace, type TaskTarget } from "@/platform/phoneWorkspace";
import { useTx } from "@/platform/i18n";
import { useAgentSettings } from "@/platform/agentSettings";
import { useFormFactor } from "@/platform/formFactor";
import { isImeKey, proseInputProps } from "@/platform/ime";
import { Button, Checkbox, Icon, Radio, T, Tabs } from "@/ui";
import clsx from "clsx";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEventHandler,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { FormCard, UrlElicitationCard } from "../FormCard";
import { Markdown } from "../Markdown";
import styles from "../Session.module.css";
import {
  asksInCard,
  commandPrefix,
  permissionDetails,
  permissionOption,
  permissionResult,
  type PermissionEntry,
} from "../permission";
import { answerQuestion, openTask, respond } from "../store";
import { sendKeyAction } from "../Composer";
import { Fold } from "./Folds";
import { providerName, type RowTask, shortTitle } from "./shared";

export type SubmitDecision = (value: string | null) => Promise<void>;

/** A comparison or other secondary view must not bypass live review on a phone. */
function ReviewTask({ task, entry }: { task: RowTask; entry: PermissionEntry | AsyncQuestionEntry }) {
  const review = () => {
    const request: TaskTarget["request"] =
      entry.type === "permission" ? { type: "permission", id: entry.id } : { type: "question", id: entry.id };
    useActiveWorkspace.setState({ target: { task: task.id, request } });
    openTask(task.id);
  };
  return (
    <Button icon="toolwindow-agents" onClick={review}>
      Open Agent Task
    </Button>
  );
}

/**
 * The answers to an open permission request. A request without options (some agents send
 * none) can still be cancelled, so the agent doesn't wait for an answer it can't get.
 */
function PermissionAnswers({
  task,
  entry,
  className,
  onReply,
}: {
  task: RowTask;
  entry: PermissionEntry;
  className?: string;
  onReply?: SubmitDecision;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const phone = useActiveWorkspace((s) => !!s.current);
  if (phone && !onReply) return <ReviewTask task={task} entry={entry} />;
  const { command } = permissionDetails(entry);
  const answer = (option: string | null) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    void (onReply ? onReply(option) : respond(task.id, entry.id, option))
      .catch((e: unknown) => setError(String(e)))
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };
  return (
    <span className={className}>
      {entry.options.length ? (
        entry.options.map((o) => {
          const { label, variant } = permissionOption(o, !!command);
          return (
            <Button
              key={o.id}
              variant={variant}
              className={styles.permissionOption}
              size="small"
              aria-label={label}
              title={o.name}
              disabled={busy}
              onClick={() => answer(o.id)}
            >
              <span className={styles.permissionOptionLabel}>{label}</span>
            </Button>
          );
        })
      ) : (
        <Button variant="ghost" disabled={busy} onClick={() => answer(null)}>
          Cancel
        </Button>
      )}
      {error && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
    </span>
  );
}

const SHORT_QUESTION_CHARS = 100;

interface QuestionContextItem {
  header?: string;
  text: string;
}

const collapseWhitespace = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Compact record for a settled question or form: always wraps the user's chosen answer(s)
 * inline in full, while folding long or multi-item question context behind a disclosure row.
 */
export function QuestionRecord({
  task,
  entry,
  regionRef,
  onFocusCapture,
  onBlurCapture,
  onDiagramDrawn,
}: {
  task: RowTask;
  entry: PermissionEntry | AsyncQuestionEntry;
  regionRef?: Ref<HTMLDivElement>;
  onFocusCapture?: FocusEventHandler<HTMLDivElement>;
  onBlurCapture?: FocusEventHandler<HTMLDivElement>;
  onDiagramDrawn?: () => void;
}) {
  const tx = useTx();
  const chosen = entry.chosen ?? "";
  let answered: boolean;
  let answerText: string;
  if (entry.type === "question") {
    answered = chosen !== "Skipped";
    if (!answered) {
      answerText = tx("Skipped");
    } else if (entry.questions.length === 1) {
      const single = entry.questions[0]!.question;
      answerText = chosen.startsWith(`${single}: `) ? chosen.slice(single.length + 2) : chosen;
    } else {
      answerText = chosen;
    }
  } else {
    const result = permissionResult(entry);
    answered = result.allowed;
    answerText = result.label ?? "";
  }

  const questions = entry.questions ?? [];
  const form = entry.type === "permission" ? (entry.form ?? null) : null;
  const fallbackTitle = shortTitle(task, entry.title.trim());

  let items: QuestionContextItem[] = [];
  let leadMessage = "";
  let needsFold = false;
  let collapsedSummary = "";
  let expandedSummary = "";

  if (questions.length > 0) {
    items = questions
      .map((q) => ({ header: q.header?.trim() || undefined, text: shortTitle(task, q.question.trim()) }))
      .filter((item) => item.text);
    if (!items.length && fallbackTitle) items = [{ text: fallbackTitle }];
    const single = items.length === 1 ? items[0]! : null;
    needsFold =
      items.length > 1 || (!!single && (single.text.includes("\n") || single.text.length > SHORT_QUESTION_CHARS));
    if (needsFold) {
      if (single) {
        collapsedSummary = collapseWhitespace(single.text);
        expandedSummary = single.header && single.header.toLowerCase() !== "question" ? single.header : tx("Question");
      } else {
        const count = items.length;
        const countLabel = tx`${count} questions`;
        const headers = items.map((item) => item.header).filter((header): header is string => !!header);
        collapsedSummary = headers.length
          ? `${countLabel} · ${headers.join(", ")}`
          : `${countLabel} · ${collapseWhitespace(items[0]!.text)}`;
        expandedSummary = countLabel;
      }
    }
  } else if (form && form.fields.length > 0) {
    const fields = form.fields;
    const message =
      fallbackTitle && !fields.some((field) => shortTitle(task, field.title.trim()) === fallbackTitle)
        ? fallbackTitle
        : "";
    if (fields.length === 1 && !message) {
      const field = fields[0]!;
      const description = field.description?.trim();
      const singleText = description
        ? `${field.title.trim()} — ${shortTitle(task, description)}`
        : shortTitle(task, field.title.trim());
      items = [{ text: singleText }];
      needsFold = singleText.includes("\n") || singleText.length > SHORT_QUESTION_CHARS;
      collapsedSummary = collapseWhitespace(singleText);
      expandedSummary = tx("Form");
    } else {
      leadMessage = message;
      items = fields.map((field) => ({
        header: field.title.trim(),
        text: shortTitle(task, field.description?.trim() || field.title.trim()),
      }));
      needsFold = true;
      const count = fields.length;
      const countLabel = count > 1 ? tx`${count} fields` : tx("Form");
      collapsedSummary = message
        ? `${collapseWhitespace(message)} · ${countLabel}`
        : `${countLabel} · ${fields.map((field) => field.title.trim()).join(", ")}`;
      expandedSummary = countLabel;
    }
  } else if (fallbackTitle || (entry.type === "permission" && entry.urlElicitation)) {
    const text = fallbackTitle || (entry.type === "permission" ? (entry.urlElicitation?.url ?? "") : "");
    items = [{ text }];
    needsFold = text.includes("\n") || text.length > SHORT_QUESTION_CHARS;
    collapsedSummary = collapseWhitespace(text);
    expandedSummary = tx("Question");
  }

  return (
    <div
      ref={regionRef}
      role="region"
      aria-label={entry.title || tx("Question")}
      tabIndex={-1}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
      className={clsx(styles.permissionLine, styles.permissionDone, styles.questionRecord)}
    >
      <Icon name={answered ? "check" : "minus"} size={14} />
      <div className={styles.questionRecordBody}>
        {needsFold ? (
          <Fold
            id={`question:${entry.type}:${entry.id}`}
            className={styles.questionRecordFold}
            summary={
              <summary className={styles.questionRecordSummary}>
                <Icon name="chevron-right" size={12} className={styles.questionRecordChevron} />
                <span className={styles.questionRecordPreview}>{collapsedSummary}</span>
                <span className={styles.questionRecordOpenLabel}>{expandedSummary}</span>
              </summary>
            }
          >
            <div className={styles.questionRecordContext}>
              {leadMessage && (
                <div className={styles.questionRecordPrompt}>
                  <Markdown
                    text={leadMessage}
                    cwd={task.cwd}
                    projectRoot={task.projectRoot}
                    isolation={task.isolation}
                    sessionKey={task.id}
                    onDiagramDrawn={onDiagramDrawn}
                  />
                </div>
              )}
              {items.map((item, i) => {
                const showHeader = !!item.header && (items.length > 1 || !!leadMessage);
                const showPrompt = !showHeader || item.text !== item.header;
                return (
                  // oxlint-disable-next-line react/no-array-index-key -- question/field wording can repeat; position is identity
                  <div key={i} className={styles.questionRecordContextItem}>
                    {showHeader && <span className={styles.questionRecordContextHeader}>{item.header}</span>}
                    {showPrompt && (
                      <div className={styles.questionRecordPrompt}>
                        <Markdown
                          text={item.text}
                          cwd={task.cwd}
                          projectRoot={task.projectRoot}
                          isolation={task.isolation}
                          sessionKey={task.id}
                          onDiagramDrawn={onDiagramDrawn}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </Fold>
        ) : (
          items[0] && (
            <div className={styles.questionRecordInlinePrompt}>
              <Markdown
                text={items[0].text}
                cwd={task.cwd}
                projectRoot={task.projectRoot}
                isolation={task.isolation}
                sessionKey={task.id}
                onDiagramDrawn={onDiagramDrawn}
              />
            </div>
          )
        )}
        <span className={clsx(styles.questionRecordAnswer, !answered && styles.questionRecordDismissed)}>
          {answerText}
        </span>
      </div>
    </div>
  );
}

/** A single inline decision, reduced to a compact record after it is answered. */
export function PermissionLine({
  task,
  entry,
  onDiagramDrawn,
  onReply,
  children,
}: {
  task: RowTask;
  entry: PermissionEntry;
  onDiagramDrawn?: () => void;
  onReply?: SubmitDecision;
  children?: ReactNode;
}) {
  const tx = useTx();
  const ref = useRef<HTMLDivElement>(null);
  const hadFocus = useRef(false);
  const { title, detail, command } = permissionDetails(entry, providerName(task.provider));
  const result = permissionResult(entry);
  useLayoutEffect(() => {
    if (entry.chosen && hadFocus.current && document.activeElement === document.body)
      ref.current?.focus({ preventScroll: true });
  }, [entry.chosen]);
  if (entry.chosen && asksInCard(entry)) {
    return (
      <QuestionRecord
        regionRef={ref}
        task={task}
        entry={entry}
        onDiagramDrawn={onDiagramDrawn}
        onFocusCapture={() => {
          hadFocus.current = true;
        }}
        onBlurCapture={(e) => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) hadFocus.current = false;
        }}
      />
    );
  }
  return (
    <div
      ref={ref}
      role="region"
      aria-label={title}
      tabIndex={entry.chosen ? -1 : undefined}
      onFocusCapture={() => {
        hadFocus.current = true;
      }}
      onBlurCapture={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) hadFocus.current = false;
      }}
      className={clsx(styles.permissionLine, entry.chosen ? styles.permissionDone : styles.permissionAsking)}
    >
      <Icon name={!entry.chosen ? "warning" : result.allowed ? "check" : "minus"} size={14} />
      <div className={styles.permissionBody}>
        {entry.chosen ? (
          <span className={styles.permissionRecord} title={detail}>
            {result.label}:{" "}
            <span className={command ? styles.permissionPrefix : undefined}>
              {command ? commandPrefix(command) : shortTitle(task, detail)}
            </span>
          </span>
        ) : (
          <>
            <span className={styles.permissionTitle}>{title}</span>
            {command ? (
              <pre className={styles.permissionCommand} tabIndex={0} aria-label={tx("Command")}>
                <code>{command}</code>
              </pre>
            ) : (
              <span className={styles.permissionDetail}>{shortTitle(task, detail)}</span>
            )}
            {entry.reason && <span className={styles.permissionDetail}>{entry.reason}</span>}
            {children}
            {!asksInCard(entry) && (
              <PermissionAnswers task={task} entry={entry} className={styles.permissionAnswers} onReply={onReply} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

export interface QuestionAnswer {
  question: AgentQuestion;
  picked: string[];
  /** The typed answer; `null` while "Other" isn't chosen. */
  other: string | null;
}

const answerItems = ({ picked, other }: QuestionAnswer) => [...picked, ...(other?.trim() ? [other.trim()] : [])];

const isAnswered = (answer: QuestionAnswer) => answerItems(answer).length > 0 && answer.other?.trim() !== "";

const RECOMMENDED_SUFFIX = " (Recommended)";

const isRecommended = (label: string) => label.endsWith(RECOMMENDED_SUFFIX);

const plainLabel = (label: string) => (isRecommended(label) ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label);

type AsyncQuestionEntry = Extract<AgentEntry, { type: "question" }>;

/** Permission forms and questions that outlive their turn: pinned above the composer. */
export function QuestionCard({
  task,
  entries,
  drafts,
}: {
  task: RowTask;
  entries: AgentEntry[] | null;
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
}) {
  const phone = useActiveWorkspace((s) => !!s.current);
  useEffect(() => {
    const open = new Set(
      entries
        ?.filter(
          (entry): entry is PermissionEntry | AsyncQuestionEntry =>
            (entry.type === "question" || entry.type === "permission") && !entry.chosen,
        )
        .map((entry) => `${entry.type}:${entry.id}`),
    );
    for (const key of drafts.current.keys()) if (!open.has(key)) drafts.current.delete(key);
  }, [entries]);
  if (task.status === "archived") return null;
  const entry =
    entries?.find(
      (candidate): candidate is PermissionEntry =>
        candidate.type === "permission" && !candidate.chosen && (!!candidate.form || !!candidate.urlElicitation),
    ) ??
    entries?.find((candidate): candidate is AsyncQuestionEntry => candidate.type === "question" && !candidate.chosen);
  if (entry && phone) return <ReviewTask task={task} entry={entry} />;
  if (entry?.type === "permission" && entry.form)
    return <FormCard key={entry.id} task={task} entry={entry} form={entry.form} />;
  if (entry?.type === "permission" && entry.urlElicitation)
    return <UrlElicitationCard key={entry.id} task={task} entry={entry} elicitation={entry.urlElicitation} />;
  return entry?.questions ? (
    <QuestionForm
      key={`${entry.type}:${entry.id}`}
      task={task}
      entry={entry}
      questions={entry.questions}
      drafts={drafts}
      pinned
    />
  ) : null;
}

export function QuestionForm({
  task,
  entry,
  questions,
  drafts,
  pinned = false,
  onDiagramDrawn,
  onReply,
}: {
  task: RowTask;
  entry: PermissionEntry | AsyncQuestionEntry;
  questions: AgentQuestion[];
  drafts: RefObject<Map<string, QuestionAnswer[]>>;
  /** Above the composer rather than in the conversation. */
  pinned?: boolean;
  onDiagramDrawn?: () => void;
  onReply?: SubmitDecision;
}) {
  const cacheKey = `${entry.type}:${entry.id}`;
  const phone = useActiveWorkspace((s) => !!s.current);
  const touch = useFormFactor((s) => s.touch);
  const tx = useTx();
  const { sendWith } = useAgentSettings();
  const [answers, setAnswers] = useState<QuestionAnswer[]>(
    () =>
      drafts.current.get(cacheKey) ??
      questions.map((question) => ({ question, picked: [], other: question.options.length ? null : "" })),
  );
  useLayoutEffect(() => {
    drafts.current.set(cacheKey, answers);
  }, [drafts, cacheKey, answers]);
  const [position, setPosition] = useState(0);
  const [hovered, setHovered] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const questionPrefix = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  // Paging with the buttons lands the keyboard focus on the question itself.
  const focusPanel = useRef(false);
  const multiple = answers.length > 1;
  const complete = answers.every(isAnswered);
  const last = position === answers.length - 1;
  const questionId = (part: string, index: number) => `${questionPrefix}-${part}-${index}`;
  useEffect(() => {
    if (!focusPanel.current) return;
    focusPanel.current = false;
    panelRef.current?.focus();
  }, [position]);
  if (phone && !onReply) return <ReviewTask task={task} entry={entry} />;
  const send = (option: string) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const value = entry.type === "question" && option === "reject" ? null : option;
    const sent = onReply
      ? onReply(value)
      : entry.type === "question"
        ? answerQuestion(task.id, entry.id, value)
        : respond(task.id, entry.id, option);
    void sent
      .catch((error: unknown) => setError(String(error)))
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };
  const submit = () =>
    send(
      JSON.stringify(
        Object.fromEntries(
          answers.map((answer) => [answer.question.answerKey ?? answer.question.question, answerItems(answer)]),
        ),
      ),
    );
  const update = (previous: QuestionAnswer, next: QuestionAnswer) =>
    setAnswers(answers.map((answer) => (answer === previous ? next : answer)));
  const goTo = (next: number, moveFocus = false) => {
    if (next < 0 || next >= answers.length) return;
    focusPanel.current = moveFocus;
    setPosition(next);
    setHovered(null);
  };
  const choose = (answer: QuestionAnswer, label: string, checked: boolean) => {
    update(
      answer,
      answer.question.multiSelect
        ? {
            ...answer,
            picked: checked ? [...answer.picked, label] : answer.picked.filter((picked) => picked !== label),
          }
        : { ...answer, picked: [label], other: null },
    );
    // Picking an option answers a single-select question in one go; answering it shows the next one.
    if (answer.question.multiSelect || isAnswered(answer) || last) return;
    goTo(position + 1, true);
  };
  const chooseOther = (answer: QuestionAnswer, checked: boolean) =>
    update(
      answer,
      answer.question.multiSelect ? { ...answer, other: checked ? "" : null } : { ...answer, picked: [], other: "" },
    );
  const chooseByNumber = (number: number) => {
    const answer = answers[position];
    if (!answer?.question.options.length) return;
    const option = answer.question.options[number - 1];
    if (option) choose(answer, option.label, !answer.picked.includes(option.label));
    else if (number === answer.question.options.length + 1) chooseOther(answer, answer.other === null);
  };
  return (
    <form
      className={clsx(styles.questionCard, pinned && styles.questionCardPinned)}
      aria-label={entry.title}
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) submit();
      }}
      onKeyDown={(event) => {
        const typing =
          event.target instanceof HTMLTextAreaElement ||
          (event.target instanceof HTMLInputElement && event.target.type === "text");
        if (event.key === "Escape" && !onReply) send("reject");
        else if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) {
          event.preventDefault();
          chooseByNumber(Number(event.key));
        }
      }}
    >
      {multiple && (
        <div inert={busy}>
          <Tabs
            variant="compact"
            layout="squeeze"
            aria-label={entry.title}
            panelIdPrefix={questionPrefix}
            activeId={String(position)}
            onSelect={(id) => {
              if (!busy) goTo(Number(id));
            }}
            items={answers.map((item, index) => ({
              id: String(index),
              label: <span>{item.question.header?.trim() || item.question.question}</span>,
              text: item.question.header?.trim() || item.question.question,
              verbatim: true,
              tooltip: item.question.question,
              trailing: isAnswered(item) ? (
                <Icon name="check" size={12} className={styles.questionTabCheck} />
              ) : undefined,
            }))}
          />
        </div>
      )}
      {/* All questions stay mounted in one grid cell, so the card keeps the tallest one's height. */}
      <div className={styles.questionPanels}>
        {answers.map((item, index) => {
          const current = index === position;
          const group = questionId("group", index);
          const hasPreviews = item.question.options.some((option) => option.preview);
          const targetLabel = (current ? hovered : null) ?? item.picked[0] ?? (item.other !== null ? group : undefined);
          const previewed =
            targetLabel === undefined
              ? item.question.options.find((option) => option.preview)
              : item.question.options.find((option) => option.label === targetLabel);
          const choices = [
            ...item.question.options.map((option) => ({
              key: option.label,
              checked: item.picked.includes(option.label),
              onChange: (checked: boolean) => choose(item, option.label, checked),
              label: (
                <span className={styles.questionOptionText}>
                  <span className={styles.questionLabel}>
                    {plainLabel(option.label)}
                    {isRecommended(option.label) && (
                      <span className={styles.questionTag}>
                        <T>Recommended</T>
                      </span>
                    )}
                  </span>
                  {option.description && <span className={styles.questionDescription}>{option.description}</span>}
                </span>
              ),
            })),
            ...(item.question.options.length
              ? [
                  {
                    key: group,
                    checked: item.other !== null,
                    onChange: (checked: boolean) => chooseOther(item, checked),
                    label: (
                      <span className={styles.questionLabel}>
                        <T>Other</T>
                      </span>
                    ),
                  },
                ]
              : []),
          ];
          return (
            <div
              key={group}
              ref={current ? panelRef : undefined}
              role={multiple ? "tabpanel" : undefined}
              id={questionId("panel", index)}
              aria-labelledby={multiple ? questionId("tab", index) : undefined}
              aria-hidden={!current}
              inert={!current}
              tabIndex={multiple && current ? 0 : -1}
              className={clsx(styles.questionPanel, !current && styles.questionPanelHidden)}
            >
              <fieldset className={styles.question} disabled={busy} aria-labelledby={questionId("prompt", index)}>
                <div id={questionId("prompt", index)} className={styles.questionPrompt}>
                  {!multiple && item.question.header && (
                    <span className={styles.questionTag}>{item.question.header}</span>
                  )}
                  <Markdown
                    text={item.question.question}
                    cwd={task.cwd}
                    projectRoot={task.projectRoot}
                    isolation={task.isolation}
                    sessionKey={task.id}
                    onDiagramDrawn={onDiagramDrawn}
                  />
                </div>
                <div className={clsx(styles.questionBody, hasPreviews && styles.questionBodyWithPreview)}>
                  <div className={styles.questionChoices}>
                    {choices.map((choice, choiceIndex) => {
                      const label = (
                        <span className={styles.questionChoice}>
                          {choice.label}
                          <span className={styles.questionKey}>{choiceIndex + 1}</span>
                        </span>
                      );
                      return (
                        <div
                          key={choice.key}
                          onMouseEnter={() => setHovered(choice.key)}
                          onMouseLeave={() => setHovered(null)}
                        >
                          {item.question.multiSelect ? (
                            <Checkbox
                              className={styles.questionOption}
                              checked={choice.checked}
                              label={label}
                              onChange={choice.onChange}
                            />
                          ) : (
                            <Radio
                              className={styles.questionOption}
                              name={group}
                              checked={choice.checked}
                              label={label}
                              onChange={() => choice.onChange(true)}
                            />
                          )}
                        </div>
                      );
                    })}
                    {item.other !== null && (
                      <div
                        // A hidden copy of the text sizes the field: measuring it in JS collapses it and moves the scroll.
                        className={clsx(
                          styles.questionAnswer,
                          item.question.options.length > 0 && styles.questionOther,
                        )}
                        data-value={item.other}
                      >
                        <textarea
                          rows={1}
                          {...proseInputProps(touch, {
                            enterKeyHint: sendWith === "enter" ? "send" : "enter",
                          })}
                          autoFocus={(!onReply && entry.type === "permission") || item.question.options.length > 0}
                          value={item.other}
                          placeholder={tx("Type your answer")}
                          onChange={(event) => update(item, { ...item, other: event.target.value })}
                          onKeyDown={(event) => {
                            // The chat's send key submits; any other Enter is a new line.
                            if (!isImeKey(event.nativeEvent) && sendKeyAction(event, sendWith, "queue")) {
                              event.preventDefault();
                              event.currentTarget.form?.requestSubmit();
                            } else if (event.key === "Escape" && item.other) {
                              event.stopPropagation();
                              update(item, { ...item, other: "" });
                            }
                          }}
                        />
                      </div>
                    )}
                  </div>
                  {hasPreviews && (
                    <div className={styles.questionPreview}>
                      {[...item.question.options, null].map((option) => {
                        const shown = option === (previewed ?? null);
                        return (
                          <div
                            key={option?.label ?? group}
                            className={clsx(styles.questionPreviewItem, shown && styles.questionPreviewActive)}
                            aria-hidden={!shown}
                          >
                            <span className={styles.questionPreviewCaption}>
                              {option ? plainLabel(option.label) : <T>Other</T>}
                            </span>
                            {option?.preview ? (
                              <pre className={styles.questionPreviewBody}>{option.preview}</pre>
                            ) : (
                              <span className={styles.questionPreviewEmpty}>
                                <T>No preview</T>
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </fieldset>
            </div>
          );
        })}
      </div>
      <div className={styles.questionActions}>
        {error && (
          <span className={styles.error} role="alert">
            {error}
          </span>
        )}
        <Button variant="ghost" disabled={busy} onClick={() => send("reject")}>
          Skip
        </Button>
        {multiple && (
          <div className={styles.questionPager}>
            <Button disabled={busy || position === 0} onClick={() => goTo(position - 1, true)}>
              Previous
            </Button>
            <span className={styles.questionPage}>
              {position + 1} / {answers.length}
            </span>
            <Button disabled={busy || position === answers.length - 1} onClick={() => goTo(position + 1, true)}>
              Next
            </Button>
          </div>
        )}
        <Button type="submit" variant="primary" disabled={busy || !complete}>
          {onReply ? <T>Send Answer</T> : <T>Submit</T>}
        </Button>
      </div>
    </form>
  );
}
