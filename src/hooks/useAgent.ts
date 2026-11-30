import { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentMessage, Attachment, Message, PermissionMode, PlanStep, SavedFlow } from '../types';
import { describeAction as describeRecorded, flowUsesData } from '../lib/flows';
import { detectar, maskValue } from '../lib/ecuador';
import { holdData } from '../lib/dataStore';
import { addUsage } from '../lib/usageLog';
import { hostOf, injectedFind, injectedReplayAct, injectedScrollTo, sameUrl, waitReady, type FindRes } from '../lib/replay';
import { readPageContext, streamAgent, type ApiMessage } from '../lib/api';
import { tableToMarkdown } from '../lib/exportDoc';
import {
  MAX_STEPS,
  STEP_BLOCK,
  type ActPlan,
  activeTabId,
  describeAction,
  inTab,
  injectedAct,
  injectedClear,
  injectedHighlight,
  injectedSnapshot,
  injectedTables,
  isBlockedHost,
  parseTask,
  requestAct,
  wantsRead,
  sameSite,
  injectedReadView,
  tabState,
} from '../lib/actions';

const uid = () => Math.random().toString(36).slice(2, 10);

class Cancelled extends Error {}

const READ_STEPS: Omit<PlanStep, 'id' | 'state'>[] = [
  { code: 'read_page()', label: 'Leer la pestaña activa' },
  { code: 'get_text("body")', label: 'Extraer el contenido visible' },
  { code: 'ask_model()', label: 'Analizar y redactar la respuesta' },
];

/**
 * Ciclo del agente.
 * - Mensaje normal: lee la pestaña → consulta al modelo (Worker /api/agent) → respuesta en streaming.
 * - "/hacer <tarea>": bucle de acciones (clic, escribir, desplazar) en la pestaña activa, de a UNA acción,
 *   con aprobación según el modo, campos sensibles bloqueados, tope de pasos y botón Detener.
 */
export function useAgent(mode: PermissionMode, opts: { onCapture?: () => void; onFlowRun?: (flowId: string, result: 'ok' | 'fail', note?: string) => void } = {}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [running, setRunning] = useState(false);
  const cancelRef = useRef({ cancelled: false });
  const approvalRef = useRef<((ok: boolean) => void) | null>(null);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const messagesRef = useRef<Message[]>([]);
  const modeRef = useRef<PermissionMode>(mode);
  const onCaptureRef = useRef(opts.onCapture);
  onCaptureRef.current = opts.onCapture;
  const onFlowRunRef = useRef(opts.onFlowRun);
  onFlowRunRef.current = opts.onFlowRun;

  messagesRef.current = messages;
  modeRef.current = mode;

  // Cancela cualquier ejecución en curso al desmontar.
  useEffect(() => {
    const token = cancelRef;
    return () => {
      token.current.cancelled = true;
      approvalRef.current?.(false);
    };
  }, []);

  const patch = useCallback((id: string, fn: (m: AgentMessage) => AgentMessage) => {
    setMessages((ms) => ms.map((m) => (m.id === id && m.role === 'agent' ? fn(m) : m)));
  }, []);

  const send = useCallback(
    async (text: string, attachments: Attachment[] = [], shown?: string) => {
      if (runningRef.current) return; // un solo agente activo a la vez
      runningRef.current = true;
      const token = { cancelled: false };
      cancelRef.current = token;
      const check = () => {
        if (token.cancelled) throw new Cancelled();
      };
      const sleep = async (ms: number) => {
        await new Promise((r) => setTimeout(r, ms));
        check();
      };

      const id = uid();
      const taskText = parseTask(text);
      const isTask = taskText !== null;
      const baseSteps: Omit<PlanStep, 'id' | 'state'>[] = isTask ? [{ code: 'snapshot()', label: 'Preparar la pestaña' }] : READ_STEPS;
      const steps: PlanStep[] = baseSteps.map((s) => ({
        ...s,
        id: uid(),
        state: 'pending',
      }));
      setMessages((ms) => [
        ...ms,
        { id: uid(), role: 'user', text: shown ?? text, attachments },
        // En chat normal los pasos internos van en segundo plano; solo las tareas /hacer muestran el plan.
        { id, role: 'agent', plan: isTask ? { steps, open: !shown, done: false } : undefined, streaming: true },
      ]);
      setRunning(true);

      const setStep = (i: number, state: PlanStep['state']) =>
        patch(id, (m) => ({
          ...m,
          plan: m.plan && { ...m.plan, steps: m.plan.steps.map((s, k) => (k === i ? { ...s, state } : s)) },
        }));

      const getMode = (): PermissionMode => modeRef.current; // se lee en cada paso: el usuario puede cambiar de modo
      const finishTask = (answer: string) =>
        // Al completar la tarea el plan se cierra solo; si algún paso quedó sin hacer, se deja abierto para ver cuál
        patch(id, (m) => ({
          ...m,
          answer,
          streaming: false,
          plan: m.plan && { ...m.plan, done: true, open: m.plan.steps.some((s) => s.state === 'skipped') ? m.plan.open : false },
        }));

      const runTask = async (task: string) => {
        if (getMode() === 'readonly') {
          setStep(0, 'skipped');
          finishTask('Estás en modo **Solo lectura**. Cambia a Manual o Automático para que pueda actuar en la página.');
          return;
        }
        if (!task) {
          setStep(0, 'skipped');
          finishTask('Escribe la tarea después de `/hacer`. Ejemplo: `/hacer escribe "zapatos" en el buscador y pulsa buscar`.');
          return;
        }
        setStep(0, 'running');
        const tab0 = await tabState();
        // Pestaña nueva o interna (chrome://…): no se puede leer, pero sí abrir una web en ella
        const tabId = tab0?.id ?? (await activeTabId());
        check();
        if (tabId === null) {
          setStep(0, 'skipped');
          finishTask('No encuentro una pestaña donde actuar. Abre una pestaña del navegador e inténtalo de nuevo.');
          return;
        }
        let baseHost = tab0?.host ?? '';
        if (tab0 && isBlockedHost(tab0.host)) {
          setStep(0, 'skipped');
          finishTask(`Por seguridad, Hanzo no actúa en **${tab0.host}** (banca y pagos).`);
          return;
        }
        setStep(0, 'done');

        let stepCount = 1;
        const addStep = (code: string, label: string, state: PlanStep['state']) => {
          const i = stepCount++;
          patch(id, (m) => ({
            ...m,
            plan: m.plan && { ...m.plan, steps: [...m.plan.steps, { id: uid(), code, label, state }] },
          }));
          return i;
        };

        const history: string[] = [];
        let final = `Llegué al tope de ${MAX_STEPS} pasos y me detuve por seguridad. Revisa cómo quedó la página; si falta algo, pídemelo de nuevo desde ahí.`;
        let bad = 0;
        const recent: string[] = []; // últimas acciones, para detectar que se quedó dando vueltas
        // Tareas de lectura (resumir, analizar…): en cada vista se le pasa el texto visible y se acumulan sus notas
        const reading = wantsRead(task);
        const notes: string[] = [];
        let scrolls = 0;
        let finished = false;
        let summarize = false; // al cerrar una lectura, el Worker redacta la respuesta final con las notas
        let lastPage = { title: '', url: '' };
        try {
          for (let n = 0; n < MAX_STEPS; n++) {
            check();
            // Cada STEP_BLOCK pasos pregunta si sigue (también en Automático): una tarea larga no corre sin control
            if (n > 0 && n % STEP_BLOCK === 0) {
              patch(id, (m) => ({
                ...m,
                approval: { action: `seguir con la tarea: llevo ${n} pasos (hasta ${Math.min(STEP_BLOCK, MAX_STEPS - n)} más)`, state: 'pending' },
              }));
              const go = await new Promise<boolean>((resolve) => {
                approvalRef.current = resolve;
              });
              approvalRef.current = null;
              check();
              patch(id, (m) => ({ ...m, approval: m.approval && { ...m.approval, state: go ? 'approved' : 'rejected' } }));
              if (!go) {
                final = `Me detuve después de ${n} pasos, como pediste. Revisa cómo quedó la página.`;
                break;
              }
            }
            if (getMode() === 'readonly') {
              final = 'Cambiaste a Solo lectura; me detuve.';
              break;
            }
            const cur = await tabState(tabId);
            check();
            if (cur && baseHost && !sameSite(cur.host, baseHost)) {
              final = `La pestaña cambió a **${cur.host}**. Por seguridad me detuve; vuelve a pedirme la tarea desde ahí.`;
              break;
            }
            if (cur && !baseHost) baseHost = cur.host;
            if (cur) lastPage = { title: cur.title ?? '', url: cur.url ?? '' };
            if (!cur && baseHost) {
              final = 'La pestaña ya no es una página web; me detuve.';
              break;
            }
            // Desde el primer instante la página muestra que Hanzo está trabajando (borde, barra y cursor), también mientras el modelo piensa
            if (cur) await inTab(tabId, injectedHighlight, [null, '']).catch(() => undefined);
            check();
            // Sin página web (pestaña nueva): no hay elementos y lo único posible es abrir una dirección
            // Elementos y texto visible se leen a la vez (en lectura), para no sumar esperas
            const [snap, view] = cur
              ? await Promise.all([
                  inTab(tabId, injectedSnapshot, []),
                  reading ? inTab(tabId, injectedReadView, [3000]).catch(() => '') : Promise.resolve(''),
                ])
              : [{ els: [], scrollY: 0, scrollMax: 0 }, ''];
            check();
            if (!snap) {
              final = 'No pude leer la página.';
              break;
            }


            const ctrl = new AbortController();
            abortRef.current = ctrl;
            let plan: ActPlan | null = null;
            try {
              plan = await requestAct(
                {
                  task,
                  page: { title: cur?.title ?? '', url: cur?.url ?? '' },
                  elements: snap.els,
                  history,
                  scroll: { y: snap.scrollY, max: snap.scrollMax },
                  ...(reading ? { read: true, view: view ?? '', notes } : {}),
                },
                ctrl.signal,
              );
            } catch (err) {
              check();
              final = `No pude contactar al modelo: ${err instanceof Error ? err.message : 'error desconocido'}`;
              break;
            }
            check();
            if (!plan) break;

            const a = plan.action;
            const note = reading ? (plan.notes ?? '').trim() : '';
            // Nota nueva solo si aporta: no se repite lo ya anotado
            const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9áéíóúñü]+/g, ' ').trim();
            const dup = note && notes.some((x) => norm(x).includes(norm(note)) || norm(note) === norm(x));
            if (note && !dup && notes.join('').length < 6000) {
              notes.push(note.slice(0, 500));
              addStep('leer', `Analizó la vista: ${note.length > 70 ? note.slice(0, 70) + '…' : note}`, 'done');
            }
            if (a.type === 'done' || a.type === 'ask') {
              final = plan.say || (a.type === 'done' ? 'Listo.' : 'Necesito más datos.');
              finished = true;
              summarize = a.type === 'done';
              break;
            }
            if (a.type === 'open') {
              let target: URL | null = null;
              try {
                target = a.url ? new URL(a.url) : null;
              } catch {
                target = null;
              }
              if (!target || (target.protocol !== 'https:' && target.protocol !== 'http:')) {
                history.push('Acción inválida: dirección no permitida');
                if (++bad >= 3) {
                  final = 'No logré decidir una dirección segura. Prueba con una tarea más concreta.';
                  break;
                }
                continue;
              }
              const odesc = describeAction(a);
              if (isBlockedHost(target.hostname)) {
                addStep(`open("${target.hostname}")`, `Bloqueado: ${odesc}`, 'skipped');
                history.push(`BLOQUEADO: ${target.hostname} es banca o pagos; Hanzo no actúa ahí`);
                if (++bad >= 3) {
                  final = `Por seguridad, Hanzo no abre ni actúa en **${target.hostname}** (banca y pagos).`;
                  break;
                }
                continue;
              }
              bad = 0;
              const oi = addStep(`open("${target.hostname}")`, odesc.charAt(0).toUpperCase() + odesc.slice(1), 'running');
              // Cambiar de sitio: en Automático se hace de inmediato; en Manual pide tu aprobación
              let okOpen = true;
              if (getMode() !== 'auto') {
                patch(id, (m) => ({ ...m, approval: { action: odesc, state: 'pending' } }));
                okOpen = await new Promise<boolean>((resolve) => {
                  approvalRef.current = resolve;
                });
                approvalRef.current = null;
                check();
                patch(id, (m) => ({ ...m, approval: m.approval && { ...m.approval, state: okOpen ? 'approved' : 'rejected' } }));
              }
              if (!okOpen) {
                setStep(oi, 'skipped');
                final = 'Rechazaste abrir esa página; detuve la tarea.';
                break;
              }
              await chrome.tabs.update(tabId, { url: target.href });
              await waitReady(tabId);
              check();
              const now = await tabState(tabId);
              setStep(oi, now ? 'done' : 'skipped');
              if (!now) {
                final = 'No pude abrir esa página.';
                break;
              }
              if (isBlockedHost(now.host)) {
                final = `Por seguridad, Hanzo no actúa en **${now.host}** (banca y pagos).`;
                break;
              }
              baseHost = now.host; // abrir fue una decisión aprobada: el sitio nuevo pasa a ser la base
              history.push(`Abrí ${now.host}`);
              await sleep(600);
              continue;
            }
            if (!cur) {
              final = 'Esta pestaña no es una página web; primero hay que abrir una dirección.';
              break;
            }
            const el = a.id !== undefined ? snap.els.find((e) => e.id === a.id) : undefined;
            if (a.type !== 'scroll' && !el) {
              history.push('Acción inválida: ese elemento no existe');
              if (++bad >= 3) {
                final = 'No logré decidir una acción segura. Prueba con una tarea más concreta.';
                break;
              }
              continue;
            }
            if (a.type === 'scroll') {
              // Según la posición real: si ya no hay más que ver, no se desplaza y se le pide cerrar con lo que tiene
              const up = a.dir === 'up';
              const atEdge = up ? snap.scrollY <= 2 : snap.scrollY >= snap.scrollMax - 2;
              scrolls++;
              const tooMany = reading && scrolls > 12;
              if (atEdge || tooMany) {
                history.push(
                  tooMany
                    ? 'Ya recorriste suficientes secciones. Responde done con el resultado a partir de tus notas.'
                    : `Ya estás ${up ? 'al inicio' : 'al final'} de la página: no hay más para ${up ? 'subir' : 'bajar'}. Usa lo que ya viste o responde done.`,
                );
                if (++bad >= 3) {
                  final = 'No hay más contenido que ver en la página.';
                  summarize = true;
                  break;
                }
                continue;
              }
            }
            const desc = describeAction(a, el);
            if (el && el.risk === 'blocked') {
              addStep(`${a.type}(#${el.id})`, `Bloqueado: ${desc}`, 'skipped');
              history.push(`BLOQUEADO: «${el.label}» es un campo sensible; no puedes usarlo`);
              if (++bad >= 3) {
                final = 'La tarea requiere campos sensibles (contraseña, tarjeta, datos de identidad). Eso lo debes hacer tú.';
                break;
              }
              continue;
            }
            bad = 0;

            const code = a.type === 'scroll' ? `scroll("${a.dir ?? 'down'}")` : `${a.type}(#${a.id})`;
            const si = addStep(code, desc.charAt(0).toUpperCase() + desc.slice(1), 'running');
            const high = el?.risk === 'high';
            // Desplazarse para leer no cambia nada en la página: no pide aprobación ni en Manual
            const needsApproval = (getMode() === 'manual' && !(reading && a.type === 'scroll')) || high;

            await inTab(tabId, injectedHighlight, [el ? el.id : null, desc]);
            if (needsApproval) {
              patch(id, (m) => ({
                ...m,
                approval: { action: desc + (high ? ' (acción sensible)' : ''), state: 'pending' },
              }));
              const ok = await new Promise<boolean>((resolve) => {
                approvalRef.current = resolve;
              });
              approvalRef.current = null;
              check();
              patch(id, (m) => ({ ...m, approval: m.approval && { ...m.approval, state: ok ? 'approved' : 'rejected' } }));
              if (!ok) {
                setStep(si, 'skipped');
                final = 'Rechazaste la acción; detuve la tarea.';
                break;
              }
            } else {
              await sleep(reading && a.type === 'scroll' ? 150 : 600); // el usuario alcanza a ver qué se va a tocar
            }

            const res = await inTab(tabId, injectedAct, [a]);
            check();
            setStep(si, res?.ok ? 'done' : 'skipped');
            history.push(`${desc} → ${res?.ok ? 'OK' : `FALLÓ: ${res?.msg ?? 'sin respuesta'}`}`);
            // Misma acción una y otra vez sin avanzar: se detiene (desplazarse puede repetirse más en páginas largas)
            // Al desplazarse, la posición cuenta: bajar y avanzar no es repetir
            const key = a.type === 'scroll' ? `${desc}@${snap.scrollY}` : desc;
            recent.push(key);
            const limit = a.type === 'scroll' ? 4 : 3;
            const tail = recent.slice(-limit);
            if (tail.length === limit && tail.every((d) => d === key)) {
              final = `Me quedé repitiendo «${desc}» sin avanzar, así que me detuve. Revisa la página o dame un detalle más de lo que buscas.`;
              summarize = true;
              break;
            }
            await sleep(reading && a.type === 'scroll' ? 500 : 900); // deja que la página reaccione (y cargue lo nuevo al bajar)
          }
          if (final.startsWith('Llegué al tope')) summarize = true;
        } finally {
          inTab(tabId, injectedClear, []).catch(() => {});
        }
        if (reading && notes.length) {
          let written = '';
          if (summarize) {
            // La respuesta final se redacta aparte, con todas las notas: no depende de lo que el modelo puso en "say"
            const si = addStep('resumir', 'Redactando la respuesta con lo que leyó', 'running');
            check();
            try {
              const ctrl = new AbortController();
              abortRef.current = ctrl;
              const r = await requestAct(
                { task, page: lastPage, elements: [], history: [], scroll: { y: 0, max: 0 }, read: true, finalize: true, notes },
                ctrl.signal,
              );
              written = (r.say || '').trim();
            } catch {
              written = '';
            }
            setStep(si, written ? 'done' : 'skipped');
          }
          if (written) final = finished ? written : `${written}\n\n_${final}_`;
          // Si no se pudo redactar, al menos se entrega lo que alcanzó a leer
          else final += `\n\n**Lo que alcancé a leer:**\n${notes.map((x) => `- ${x}`).join('\n')}`;
        }
        finishTask(final);
      };

      try {
        if (taskText !== null) {
          await runTask(taskText);
          return;
        }
        await sleep(300); // "Pensando…"
        setStep(0, 'running');
        const page = await readPageContext();
        check();
        setStep(0, 'done');
        setStep(1, 'running');
        await sleep(150);
        setStep(1, 'done');
        setStep(2, 'running');

        const image = [...attachments].reverse().find((a) => a.url && a.kind !== 'file')?.url;
        const history: ApiMessage[] = [];
        for (const m of messagesRef.current) {
          if (m.local) continue; // lo hecho solo en la extensión (tablas extraídas) no va al modelo
          if (m.role === 'user') history.push({ role: 'user', content: m.text });
          else if (m.answer) history.push({ role: 'assistant', content: m.answer });
        }
        history.push({ role: 'user', content: text });

        const ctrl = new AbortController();
        abortRef.current = ctrl;
        let acc = '';
        // Los fragmentos llegan decenas de veces por segundo: se pintan como mucho una vez por fotograma
        // (evita volver a dibujar todo el chat en cada fragmento y que el panel se sienta pesado).
        let raf = 0;
        const flush = () => {
          raf = 0;
          const text = acc;
          patch(id, (m) => ({ ...m, answer: text }));
        };
        const cancelFlush = () => {
          if (raf) cancelAnimationFrame(raf);
          raf = 0;
        };
        try {
          await streamAgent({ messages: history, page, image }, (t) => {
            acc += t;
            if (!raf) raf = requestAnimationFrame(flush);
          }, ctrl.signal);
          cancelFlush();
          if (acc) flush();
        } catch (err) {
          cancelFlush();
          if (acc && token.cancelled) flush(); // al detener se conserva lo ya escrito
          check();
          const msg = err instanceof Error ? err.message : 'Error desconocido';
          acc = acc || `No pude contactar al modelo: ${msg}`;
          patch(id, (m) => ({ ...m, answer: acc }));
        }
        check();
        setStep(2, 'done');
        patch(id, (m) => ({ ...m, plan: m.plan && { ...m.plan, done: true, open: false }, streaming: false }));
      } catch (e) {
        if (!(e instanceof Cancelled)) throw e;
        patch(id, (m) => ({
          ...m,
          streaming: false,
          stopped: true,
          approval: m.approval?.state === 'pending' ? { ...m.approval, state: 'rejected' } : m.approval,
          plan: m.plan && {
            ...m.plan,
            steps: m.plan.steps.map((s) => (s.state === 'running' || s.state === 'pending' ? { ...s, state: 'skipped' } : s)),
          },
        }));
      } finally {
        if (cancelRef.current === token) {
          runningRef.current = false;
          setRunning(false);
        }
      }
    },
    [mode, patch],
  );


  /**
   * Repite acciones grabadas (todo el flujo, o una sola si se da `onlyId`) en la pestaña activa.
   * Pulsar "Repetir" es el permiso para los pasos normales; los sensibles (enviar, pagar, borrar…)
   * siempre piden aprobación, y los campos de contraseña o pago los completa la persona.
   */
  const replay = useCallback(
    async (flow: SavedFlow, onlyId?: string, data?: string) => {
      if (runningRef.current) return;
      const list = onlyId ? flow.actions.filter((a) => a.id === onlyId) : flow.actions;
      if (list.length === 0) return;
      // Un flujo que toma un dato de la página no se repite sin ese dato: nunca se escribe el valor de ejemplo en un sistema real
      if (data === undefined && list.some((a) => a.var)) {
        setMessages((ms) => [
          ...ms,
          { id: uid(), role: 'user', text: onlyId ? `▶ Repetir: ${describeRecorded(list[0])}` : `▶ Repetir «${flow.title}»`, attachments: [], local: true },
          {
            id: uid(),
            role: 'agent',
            local: true,
            answer: 'Este flujo usa un **dato marcado**. Marca el dato en la página (un RUC, una clave de acceso, un monto…), pulsa «Usar dato» en la burbuja y elige el flujo ahí.',
          },
        ]);
        return;
      }
      runningRef.current = true;
      const token = { cancelled: false };
      cancelRef.current = token;
      const check = () => {
        if (token.cancelled) throw new Cancelled();
      };
      const sleep = async (ms: number) => {
        await new Promise((r) => setTimeout(r, ms));
        check();
      };

      const getMode = (): PermissionMode => modeRef.current; // el usuario puede cambiar de modo a mitad
      const id = uid();
      const steps: PlanStep[] = list.map((a) => ({
        id: uid(),
        code: `${a.type}()`,
        label: describeRecorded(a),
        state: 'pending',
      }));
      setMessages((ms) => [
        ...ms,
        {
          id: uid(),
          role: 'user',
          text: onlyId ? `▶ Repetir: ${describeRecorded(list[0])}` : `▶ Repetir «${flow.title}»`,
          attachments: [],
        },
        { id, role: 'agent', replay: true, plan: { steps, open: true, done: false }, streaming: true },
      ]);
      setRunning(true);

      const setStep = (i: number, state: PlanStep['state']) =>
        patch(id, (m) => ({
          ...m,
          plan: m.plan && { ...m.plan, steps: m.plan.steps.map((s, k) => (k === i ? { ...s, state } : s)) },
        }));
      const ask = async (text: string) => {
        patch(id, (m) => ({ ...m, approval: { action: text, state: 'pending' } }));
        const ok = await new Promise<boolean>((resolve) => {
          approvalRef.current = resolve;
        });
        approvalRef.current = null;
        check();
        patch(id, (m) => ({ ...m, approval: m.approval && { ...m.approval, state: ok ? 'approved' : 'rejected' } }));
        return ok;
      };

      // Abrir una página: en Automático se hace de inmediato; en Manual se pide aprobación (los sitios de banca/pagos siguen bloqueados)
      const askOpen = async (text: string) => (modeRef.current === 'auto' ? true : ask(text));

      let final = onlyId ? 'Listo: repetí la acción.' : 'Listo: repetí todas las acciones grabadas.';
      let completed = false;
      let began = false; // llegó a ejecutar al menos un paso
      let wasCancelled = false;
      let tabId: number | null = null;
      try {
        if (getMode() === 'readonly') {
          final = 'Estás en modo **Solo lectura**. Cambia a Manual o Automático para que pueda actuar en la página.';
          return;
        }
        let t0 = await tabState();
        check();
        // Pestaña nueva o interna: si el flujo tiene página de inicio, se abre con tu aprobación
        const startFirst = onlyId ? undefined : flow.startUrl;
        if (!t0 && startFirst && /^https?:/.test(startFirst) && !isBlockedHost(hostOf(startFirst))) {
          const aid = await activeTabId();
          check();
          if (aid !== null) {
            if (!(await askOpen(`abrir ${startFirst} para empezar el flujo`))) {
              final = 'No abrí la página de inicio; detuve la repetición.';
              return;
            }
            await chrome.tabs.update(aid, { url: startFirst });
            await waitReady(aid);
            check();
            t0 = await tabState(aid);
          }
        }
        if (!t0) {
          final = 'No puedo actuar en esta pestaña. Abre una página web normal (http o https).';
          return;
        }
        tabId = t0.id;
        if (isBlockedHost(t0.host)) {
          final = `Por seguridad, Hanzo no actúa en **${t0.host}** (banca y pagos).`;
          return;
        }

        // Punto de partida: solo se cambia de sitio con tu aprobación.
        const startHost = hostOf(onlyId ? list[0].url : flow.startUrl ?? list[0].url);
        if (startHost && startHost !== hostOf(t0.url)) {
          const startUrl = onlyId ? list[0].url : flow.startUrl ?? list[0].url;
          if (onlyId || isBlockedHost(startHost)) {
            final = isBlockedHost(startHost)
              ? `Por seguridad, Hanzo no actúa en **${startHost}** (banca y pagos).`
              : `Esta acción se grabó en **${startHost}**. Abre esa página y vuelve a pulsarla.`;
            return;
          }
          if (!(await askOpen(`abrir ${startUrl} para empezar el flujo`))) {
            final = 'No abrí la página de inicio; detuve la repetición.';
            return;
          }
          await chrome.tabs.update(t0.id, { url: startUrl });
          await waitReady(t0.id);
          check();
        }

        const tid = t0.id;
        let finished = true;
        for (let i = 0; i < list.length; i++) {
          check();
          if (getMode() === 'readonly') {
            final = 'Cambiaste a Solo lectura; me detuve.';
            finished = false;
            break;
          }
          const a = list[i];
          const prev = i > 0 ? list[i - 1] : undefined;
          const desc = describeRecorded(a);
          setStep(i, 'running');
          began = true;

          const cur = await tabState(tid);
          check();
          if (!cur) {
            final = 'La pestaña ya no está disponible; me detuve.';
            finished = false;
            break;
          }
          if (isBlockedHost(cur.host)) {
            final = `Por seguridad, Hanzo no actúa en **${cur.host}** (banca y pagos).`;
            finished = false;
            break;
          }

          if (a.type === 'capture') {
            onCaptureRef.current?.();
            setStep(i, 'done');
            await sleep(700);
            continue;
          }
          if (a.type === 'scroll') {
            await inTab(tid, injectedScrollTo, [Number(a.value) || 0]);
            setStep(i, 'done');
            await sleep(500);
            continue;
          }
          if (a.type === 'navigate') {
            if (!sameUrl(cur.url, a.url)) await waitReady(tid, 4000); // quizá el clic anterior ya está navegando
            const now = await tabState(tid);
            check();
            if (now && sameUrl(now.url, a.url)) {
              setStep(i, 'done');
              continue;
            }
            const target = hostOf(a.url);
            if (!target || isBlockedHost(target)) {
              final = `Por seguridad no abro ${target || 'esa dirección'}; me detuve.`;
              setStep(i, 'skipped');
              finished = false;
              break;
            }
            if (!now || target !== hostOf(now.url)) {
              if (!(await askOpen(`abrir ${a.url}`))) {
                final = 'Rechazaste abrir otra página; detuve la repetición.';
                setStep(i, 'skipped');
                finished = false;
                break;
              }
            }
            await chrome.tabs.update(tid, { url: a.url });
            await waitReady(tid);
            check();
            setStep(i, 'done');
            await sleep(500);
            continue;
          }

          // Acciones sobre un elemento: la página debe ser la que se grabó
          if (hostOf(a.url) && hostOf(a.url) !== hostOf(cur.url)) {
            final = `La página cambió a **${hostOf(cur.url)}** (se grabó en ${hostOf(a.url)}). Por seguridad me detuve.`;
            setStep(i, 'skipped');
            finished = false;
            break;
          }
          // Un envío que provocó el clic o Enter anterior ya se hizo con ese paso: no se repite
          if (a.type === 'submit' && prev && (prev.type === 'click' || prev.type === 'key') && a.t - prev.t < 1000) {
            setStep(i, 'done');
            continue;
          }

          let f: FindRes | undefined;
          for (let k = 0; k < 12; k++) {
            check();
            try {
              f = await inTab(tid, injectedFind, [{ selector: a.selector, label: a.label, type: a.type, value: a.var ? data : a.value }]);
            } catch {
              f = undefined; // la página aún está cargando
            }
            if (f?.found) break;
            await sleep(500);
          }
          if (!f?.found) {
            final = `No encontré «${a.label || 'el elemento'}» en esta página. Abre la página donde empezó la grabación${
              flow.startUrl ? ` (${flow.startUrl})` : ''
            } y vuelve a intentarlo.`;
            setStep(i, 'skipped');
            finished = false;
            break;
          }

          await inTab(tid, injectedHighlight, [0, desc]);
          if (f.risk === 'blocked') {
            // Contraseñas, tarjetas, identidad: nunca se rellenan; lo hace la persona
            const ok = await ask(`que completes tú el campo «${f.label}» (dato sensible: no se guarda ni lo toco). Hazlo en la página y aprueba para continuar`);
            await inTab(tid, injectedClear, []).catch(() => {});
            if (!ok) {
              final = 'Detuve la repetición porque no se completó el campo sensible.';
              setStep(i, 'skipped');
              finished = false;
              break;
            }
            setStep(i, 'done');
            await sleep(400);
            continue;
          }
          if (f.risk === 'high' || a.type === 'submit') {
            if (!(await ask(`${desc} (acción sensible)`))) {
              final = 'Rechazaste la acción; detuve la repetición.';
              setStep(i, 'skipped');
              finished = false;
              break;
            }
          } else {
            await sleep(450); // alcanzas a ver qué se va a tocar
          }

          const res = await inTab(tid, injectedReplayAct, [{ type: a.type, value: a.var ? data : a.value }]);
          check();
          if (!res?.ok) {
            final = `No pude ${desc.charAt(0).toLowerCase()}${desc.slice(1)}: ${res?.msg ?? 'sin respuesta'}.`;
            setStep(i, 'skipped');
            finished = false;
            break;
          }
          setStep(i, 'done');
          await sleep(500);
          await waitReady(tid, 8000); // si la acción abrió otra página, se espera a que cargue
          check();
        }
        completed = finished;
      } catch (e) {
        if (!(e instanceof Cancelled)) throw e;
        wasCancelled = true;
        patch(id, (m) => ({
          ...m,
          streaming: false,
          stopped: true,
          approval: m.approval?.state === 'pending' ? { ...m.approval, state: 'rejected' } : m.approval,
          plan: m.plan && {
            ...m.plan,
            steps: m.plan.steps.map((s) => (s.state === 'running' || s.state === 'pending' ? { ...s, state: 'skipped' } : s)),
          },
        }));
      } finally {
        if (tabId !== null) inTab(tabId, injectedClear, []).catch(() => {});
        if (!wasCancelled) {
          // Solo cuenta la repetición completa del flujo (no un paso suelto) y solo si no la cancelaste
          if (!onlyId && began) onFlowRunRef.current?.(flow.id, completed ? 'ok' : 'fail', completed ? undefined : final.replace(/\*\*/g, ''));
          // Registro de uso con el dato enmascarado (nunca el valor completo)
          if (!onlyId && began && data !== undefined) {
            addUsage({
              t: Date.now(),
              kind: detectar(data)?.kind ?? 'dato',
              masked: maskValue(data),
              flow: flow.title,
              host: flow.host,
              result: completed ? 'ok' : 'fail',
              note: completed ? undefined : final.replace(/\*\*/g, ''),
            });
          }
          patch(id, (m) => ({
            ...m,
            answer: final,
            streaming: false,
            plan: m.plan && {
              ...m.plan,
              done: true,
              open: completed ? false : m.plan.open,
              steps: completed
                ? m.plan.steps
                : m.plan.steps.map((s) => (s.state === 'running' || s.state === 'pending' ? { ...s, state: 'skipped' } : s)),
            },
          }));
        }
        if (cancelRef.current === token) {
          runningRef.current = false;
          setRunning(false);
        }
      }
    },
    [patch],
  );

  const stop = useCallback(() => {
    cancelRef.current.cancelled = true;
    abortRef.current?.abort();
    approvalRef.current?.(false);
    approvalRef.current = null;
    runningRef.current = false;
    setRunning(false);
  }, []);

  const resolveApproval = useCallback((ok: boolean) => approvalRef.current?.(ok), []);

  const togglePlan = useCallback(
    (id: string) => patch(id, (m) => ({ ...m, plan: m.plan && { ...m.plan, open: !m.plan.open } })),
    [patch],
  );

  const reset = useCallback(() => {
    stop();
    setMessages([]);
  }, [stop]);

  /** Abre una conversación guardada (detiene lo que esté en curso). */
  const load = useCallback(
    (list: Message[]) => {
      stop();
      setMessages(list);
    },
    [stop],
  );

  // Botón "Detener" de la barra que Hanzo muestra en la página
  useEffect(() => {
    const onMsg = (m: { type?: string }, _s: unknown, reply: (r: boolean) => void) => {
      if (m?.type === 'hanzo-stop') {
        stop();
        reply(true); // confirma a la página que el panel sigue abierto y se encarga de limpiar
      }
    };
    try {
      chrome.runtime.onMessage.addListener(onMsg);
    } catch {
      return;
    }
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, [stop]);

  /** Extrae las tablas de la pestaña activa y las muestra como tablas descargables. Todo ocurre en el navegador. */
  const extractTables = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true); // bloquea el envío mientras se leen las tablas, para no perder lo que se escriba
    const id = uid();
    setMessages((ms) => [
      ...ms,
      { id: uid(), role: 'user', text: 'Extraer las tablas de esta página', attachments: [], local: true },
      { id, role: 'agent', streaming: true, local: true },
    ]);
    const done = (answer: string) => patch(id, (m) => ({ ...m, answer, streaming: false }));
    try {
      const tabId = await activeTabId();
      if (tabId === null) return done('No encuentro una pestaña de la que leer. Abre una página con tablas e inténtalo de nuevo.');
      const r = await inTab(tabId, injectedTables, []);
      if (!r) return done('No pude leer esta página. Las páginas internas del navegador (chrome://) y la tienda de extensiones no se pueden leer.');
      if (r.tables.length === 0)
        return done('No encontré tablas en esta página. Si los datos se ven como tabla pero no se extraen, la página los dibuja de otra forma: pídeme que los lea y los ordene.');
      const parts = r.tables.map(
        (t, i) =>
          `## ${t.title || `Tabla ${i + 1}`}\n\n${tableToMarkdown(t.rows)}${t.cut ? `\n\n_Solo se leyeron las primeras ${t.rows.length - 1} filas de esta tabla._` : ''}`,
      );
      const extra = r.found > r.tables.length ? `\n\nHay ${r.found - r.tables.length} tablas más en la página que no se incluyeron (máximo ${r.tables.length}).` : '';
      const host = (await tabState(tabId))?.host;
      done(
        `# Tablas${host ? ` de ${host}` : ' de la página'}\n\nEncontré ${r.found} ${r.found === 1 ? 'tabla' : 'tablas'}. Descárgalas con **Descargar**: en Excel cada una queda en su hoja.\n\n${parts.join('\n\n')}${extra}`,
      );
    } catch {
      done('No pude leer las tablas de esta página.');
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, [patch]);

  /** Dato marcado en la página (burbuja «Usar dato»): se reconoce aquí, sin IA, y ofrece los flujos que lo usan. */
  const addDataCard = useCallback((text: string, flows: SavedFlow[]) => {
    const info = detectar(text);
    if (!info) {
      setMessages((ms) => [...ms, { id: uid(), role: 'agent', local: true, answer: 'No pude reconocer ese dato. Marca un RUC, una clave de acceso de factura, un número de DAI o un monto con «$».' }]);
      return;
    }
    const ref = uid();
    holdData(ref, info.value);
    const usable = flows.filter(flowUsesData).map((f) => ({ id: f.id, title: f.title }));
    const answer = `**${info.title}** · ${maskValue(info.value)}\n\n${info.lines.map((l) => `- ${l}`).join('\n')}`;
    setMessages((ms) => [...ms, { id: uid(), role: 'agent', local: true, answer, dataCard: { ref, kind: info.kind, flows: usable } }]);
  }, []);

  return { messages, running, send, replay, stop, resolveApproval, togglePlan, reset, load, extractTables, addDataCard };
}
