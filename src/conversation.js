import { isGroceryConfirmation } from './workflow.js';

const QUESTION = {
  feeling: 'How are you feeling today?',
  plans: 'What are you looking forward to today?',
};
const MAX_TURNS = 12;
const MAX_TURN_LENGTH = 600;
const THINK_TIMEOUT = 3_500;
const STOPPED = { ok: false, message: 'This conversation has ended.' };
const moodWords = {
  positive: /\b(?:happy|content|cheerful|glad|grateful|great|good|excited|hopeful|pleased|relieved|looking forward)\b/i,
  negative: /\b(?:lonely|sad|upset|anxious|worried|frustrated|overwhelmed|unhappy|down)\b/i,
  neutral: /\b(?:okay|ok|fine|neutral|same as usual)\b/i,
};
const groceryRequest = /\b(?:grocer(?:y|ies)|shopping list|pick up|buy|get us|get me|(?:ask|tell) (?:daniel|my son|him) to get|(?:need|would like|add|remove|replace|change|(?:could|can|would) you (?:please )?get) (?:some |a |the )?(?:\d+ |two |three )?(?:milk|eggs|bread|apples|oranges|rice|bananas|pears|tofu|vegetables|yogurt|oats|tomatoes|butter|coffee|tea)\b)/i;
const groceryExtract = /\b(?:pick up|buy|get|bring|put down|we need|i need|add)\s+(.+)$/i;
const skip = /^(?:(?:can|could) we |let's )?(?:please )?(?:skip|pass)(?: (?:this|that|it|both|all|today|questions?|the (?:feeling|plans?|check in|questions?))\b.*)?$|\b(?:no comment|next question|(?:rather not|prefer not to)(?: answer| say| talk about it| share)?$|don't want to (?:answer|say|talk about|share))\b/i;
const plan = /\b(?:look(?:ing)? forward|plan to|hope to|hoping to|will be|nothing (?:planned|in particular)|no plans)\b/i;
const planDetail = /\b(?:walk|walks|walking|lunch|dinner|breakfast|coffee|garden(?:ing)?|visit(?:s|ing)?|meeting|seeing|volunteering|practice|attending|taking|going|coming|watching|playing|reading|baking|painting|calling|celebrating)\b/i;

function words(text) {
  return String(text).toLowerCase().replace(/[’‘]/g, "'").match(/[\p{L}\p{N}']+/gu)?.join(' ') ?? '';
}

function splitClauses(text) {
  return text.split(/[.!?;]|(?:,|\band\b|\bbut\b)\s+(?=(?:i\b|i'm\b|could\b|can\b|please\b|also\b|skip\b|ask\b))/i)
    .map(clause => clause.trim()).filter(Boolean);
}

function conversationAside(text) {
  const normalized = words(text).replace(/^(?:(?:um+|uh+|hmm+|erm|well|oh)\b\s*)+/, '');
  return !normalized || /^(?:yes|no|ok|okay|right|hello|hi|good morning|good afternoon|good evening)$/.test(normalized)
    || /^(?:thanks|thank you|let me think|give me (?:a moment|a second)|hold on|hang on|one (?:moment|second)|just a (?:moment|second))\b/.test(normalized)
    || /^(?:(?:can|could|would|will) you |please )?(?:speak (?:up|louder|slower|more slowly)|turn (?:up|down) (?:your |the )?(?:volume|sound)|repeat|say that again)\b/.test(normalized)
    || /^(?:can|could|do|did) (?:you hear me|i hear you)\b|\b(?:microphone (?:works|working|is working)|what did i say (?:yesterday|last time))\b/.test(normalized);
}

function includesQuote(text, quote) {
  if (typeof quote !== 'string') return false;
  const evidence = words(quote);
  return Boolean(evidence && ` ${words(text)} `.includes(` ${evidence} `));
}

function itemList(text) {
  return text.replace(/[.!?]+$/, '').replace(/\s+(?:please|thanks|thank you|for me|on the list)$/i, '').split(/,|\s+and\s+/i)
    .map(item => item.trim().replace(/^(?:(?:and|some|also|me|us)\s+)+/i, ''))
    .filter(item => item && !/^(?:groceries|the groceries|groceries for (?:me|us)|my shopping|a few things)$/i.test(item));
}

function listedItems(items, current, currentUtterance) {
  if (!Array.isArray(items) || !items.length || items.length > 20) return false;
  const quantities = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const equivalentWords = text => words(text).replace(/\b(?:10|[0-9])\b/g, number => quantities[Number(number)]);
  const sources = [...current, currentUtterance].map(equivalentWords);
  return items.every(item => typeof item === 'string' && item.length <= 90 && /^[\p{L}\p{N}][\p{L}\p{N}\s&.()’'/-]*$/u.test(item)
    && sources.some(source => ` ${source} `.includes(` ${equivalentWords(item)} `)));
}

function fallbackItems(text, current) {
  for (const clause of splitClauses(text)) {
    const replacement = clause.match(/\b(?:replace|change|swap)\s+(.+?)\s+(?:with|to|for)\s+(.+)$/i);
    if (current.length && replacement) {
      const original = words(replacement[1]);
      if (current.some(item => words(item) === original)) {
        return current.flatMap(item => words(item) === original ? itemList(replacement[2]) : [item]);
      }
    }
    const instead = clause.match(/\b(.+?)\s+instead of\s+(.+)$/i);
    if (current.length && instead) {
      const original = words(instead[2].replace(/\s+please$/i, ''));
      const replacementItems = itemList(instead[1].replace(/^(?:(?:could you|please|get|use|make that|actually|no)[, ]+)+/i, ''));
      if (replacementItems.length && current.some(item => words(item) === original)) {
        return current.flatMap(item => words(item) === original ? replacementItems : [item]);
      }
    }
    const remove = clause.match(/\b(?:remove|take off|drop|no more|no)\s+(.+)$/i);
    if (current.length && remove) {
      const removed = new Set(itemList(remove[1]).map(words));
      const remaining = current.filter(item => !removed.has(words(item)));
      if (remaining.length !== current.length) return remaining;
    }
    const add = clause.match(groceryExtract);
    if (add && (current.length || groceryRequest.test(clause))) {
      const items = itemList(add[1]);
      if (items.length) return [...current, ...items];
    }
  }
  return null;
}

function groceryCancellation(text) {
  return /^(?:(?:no|actually|please) )?(?:cancel|discard|forget|never mind)(?: (?:this|the|my|that) (?:groceries|(?:grocery )?list|request)| it)?(?: please)?$/.test(words(text));
}

function checkInEvidence(text, pending, ordinaryAnswer) {
  const result = {};
  for (const clause of splitClauses(text)) {
    if (groceryRequest.test(clause) || conversationAside(clause)) continue;
    if (skip.test(words(clause))) {
      if (/\b(?:both|all)\b/i.test(clause)) return { feeling: { status: 'skipped', quote: clause }, plans: { status: 'skipped', quote: clause } };
      const question = /\b(?:feeling|mood)\b/i.test(clause) ? 'feeling' : /\b(?:plans|looking forward)\b/i.test(clause) ? 'plans' : pending;
      if (question) result[question] = { status: 'skipped', quote: clause };
    } else if (plan.test(clause) || (ordinaryAnswer && pending === 'plans' && !text.endsWith('?')
      && (planDetail.test(clause) || words(clause) === 'nothing'))) {
      result.plans = { status: 'answered', quote: clause };
    } else if (/\b(?:i(?:'m| am) feeling|i feel|i felt)\s+\S/i.test(clause)
      || (ordinaryAnswer && !text.endsWith('?') && (Object.values(moodWords).some(pattern => pattern.test(clause))
        || /\b(?:tired|rested|sore|under the weather|could be better|so[ -]so|not sure(?: how i feel)?)\b/i.test(clause)))) {
      result.feeling = { status: 'answered', quote: clause };
    }
  }
  return result;
}

function checkInSummary(companion, answers) {
  const sentence = (question, label) => {
    const entry = answers[question];
    if (entry.status === 'skipped') return `${label}: skipped.`;
    return `${label}: “${entry.quote.slice(0, 88).trim().replace(/[.,!?;:]+$/, '')}.”`;
  };
  return `${companion} checked in. ${sentence('feeling', 'How she feels')} ${sentence('plans', 'Looking ahead')}`;
}

function moodFor(answers) {
  const spoken = Object.values(answers).filter(answer => answer.status === 'answered').map(answer => answer.quote);
  const affirmative = spoken.flatMap(splitClauses).filter(clause => !/\b(?:not|never|no longer|don't)\b/i.test(clause));
  const positive = affirmative.some(clause => moodWords.positive.test(clause));
  const negative = affirmative.some(clause => moodWords.negative.test(clause));
  if (positive && negative) return 'mixed';
  if (positive) return 'positive';
  if (negative) return 'negative';
  return affirmative.some(clause => moodWords.neutral.test(clause)) ? 'neutral' : 'unclear';
}

export function createConversation({ workflow, context = {}, signal, say, onError = () => {} }) {
  const lifetime = new AbortController();
  const companion = context.companion || 'Auntie Mei';
  const caregiver = (context.caregiver || 'Daniel').split(' ')[0];
  const previousCheckIn = context.previousCheckIn?.summary?.slice(0, 280) ?? null;
  let queue = Promise.resolve();
  let turns = [];
  let answers = {};
  let readback = null;
  let shared = false;
  let askedForGroceries = false;
  let referredToYesterday = false;
  let classifierAvailable = true;
  let latestTurn = 0;
  const running = () => !lifetime.signal.aborted && !signal?.aborted;
  const pendingQuestion = () => shared ? null : !answers.feeling ? 'feeling' : !answers.plans ? 'plans' : null;

  function remember(role, text) {
    turns.push({ role, text: text.slice(0, MAX_TURN_LENGTH) });
    if (turns.length > MAX_TURNS) turns.shift();
  }

  function enqueue(action) {
    const work = queue.then(async () => running() ? await action() : STOPPED).catch(() => {
      if (running()) onError('Daylight could not complete that step. You can try again in this conversation.');
      return { ok: false, message: 'Daylight could not complete that step.' };
    });
    queue = work;
    return work;
  }

  async function speak(text, nextReadback = null) {
    if (!running() || !text) return;
    const metadata = nextReadback ? { purpose: 'grocery_readback', readbackId: nextReadback } : undefined;
    if (nextReadback) readback = { id: nextReadback, complete: false };
    remember('assistant', text);
    await say(text, metadata);
  }

  function nextPrompt(includePrevious = true) {
    const next = pendingQuestion();
    if (!next) return '';
    if (includePrevious && next === 'plans' && !referredToYesterday && /\borchids\b/i.test(previousCheckIn ?? '')) {
      referredToYesterday = true;
      return `You mentioned your orchids last time. ${QUESTION[next]}`;
    }
    return QUESTION[next];
  }

  async function classify() {
    if (!classifierAvailable) return null;
    const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(THINK_TIMEOUT)]);
    try {
      const response = await fetch('/api/voice/turn', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: deadline,
        body: JSON.stringify({
          turns,
          context: {
            previousCheckIn,
            groceryItems: workflow.snapshot().groceryDraft?.items ?? null,
            checkInShared: shared,
            pendingQuestion: pendingQuestion(),
            groceryReadbackComplete: readback?.complete ?? false,
          },
        }),
      });
      if (!response.ok) {
        if ([401, 402, 403, 404, 429, 503].includes(response.status)) classifierAvailable = false;
        return null;
      }
      return await response.json();
    } catch {
      return null;
    }
  }

  function invoke(name, args) {
    return workflow.handleTool(name, args, { signal: lifetime.signal });
  }

  async function completeIfReady(sentiment) {
    if (shared || !answers.feeling || !answers.plans || workflow.snapshot().groceryDraft) return null;
    const groundedMood = moodFor(answers);
    const result = await invoke('complete_check_in', {
      feelingStatus: answers.feeling.status, feelingQuote: answers.feeling.quote,
      plansStatus: answers.plans.status, plansQuote: answers.plans.quote,
      summary: checkInSummary(companion, answers), sentiment: groundedMood === 'mixed' ? groundedMood : sentiment || groundedMood,
    });
    if (result?.ok) shared = true;
    return result;
  }

  async function finishGroceries(result, acknowledgment) {
    if (result?.ok && running()) {
      readback = null;
      askedForGroceries = false;
      const completed = await completeIfReady();
      await speak([acknowledgment, completed?.say || nextPrompt()].filter(Boolean).join(' '));
    } else if (result?.say && result.readbackId) await speak(result.say, result.readbackId);
    else if (running()) {
      const message = workflow.snapshot().error
        ? 'I couldn’t send the list just now. You can try confirming it again.'
        : 'Please say yes after I finish reading the list, or tap Confirm list.';
      await speak(message);
    }
    return result;
  }

  async function processTurn(text, arrival) {
    workflow.observeUserUtterance(text);
    remember('user', text);
    const current = workflow.snapshot().groceryDraft?.items ?? [];
    if (current.length && isGroceryConfirmation(text)) {
      return finishGroceries(await invoke('confirm_grocery_list'), `I’ve sent the list to ${caregiver}.`);
    }
    if (current.length && groceryCancellation(text)) {
      return finishGroceries(await invoke('cancel_grocery_list'), 'I’ve discarded the list.');
    }

    const groceryIntent = groceryRequest.test(text);
    const wasAskingForItems = askedForGroceries;
    const inferred = await classify();
    if (!running()) return STOPPED;
    const action = inferred?.action;
    const args = action?.arguments;
    const groceryAction = action?.name === 'stage_grocery_list';
    const evidence = checkInEvidence(text, pendingQuestion(), !current.length && !wasAskingForItems && !groceryIntent && !groceryAction);
    if (!shared) Object.assign(answers, evidence);

    if (current.length || groceryIntent || groceryAction || wasAskingForItems) {
      const localItems = fallbackItems(text, current);
      if (localItems?.length === 0) return finishGroceries(await invoke('cancel_grocery_list'), 'I’ve cleared the list.');
      const candidates = [groceryAction ? args?.items : null, localItems,
        wasAskingForItems && !current.length && !conversationAside(text) ? itemList(text.replace(/^(?:i'd like|i would like|some|please)\s+/i, '')) : null];
      const items = candidates.find(list => listedItems(list, current, conversationAside(text) ? '' : text));
      if (items) {
        const result = await invoke('stage_grocery_list', { items });
        if (result?.ok && result.say && result.readbackId) {
          askedForGroceries = false;
          await speak(result.say, result.readbackId);
          return result;
        }
      }
      askedForGroceries = true;
      if (arrival === latestTurn) await speak(current.length ? 'What would you like me to add, replace, or remove?' : 'What groceries would you like me to add?');
      return { ok: true };
    }

    if (shared) {
      const edited = /^(?:please )?(?:change|correct|update) (?:the |my |that )?(?:summary|check-in)(?: to say| to| and say)\s+(.+)$/i.exec(text);
      const supportedCorrection = action?.name === 'correct_check_in' && args?.summary && includesQuote(text, args.correctionQuote)
        && !conversationAside(text) && !conversationAside(args.correctionQuote);
      if (supportedCorrection || edited) {
        const result = await invoke('correct_check_in', edited
          ? { correctionQuote: text, summary: edited[1] }
          : { correctionQuote: args.correctionQuote, summary: args.summary, sentiment: args.sentiment });
        await speak(result?.ok ? result.say || 'I’ve updated the check-in.' : 'Please tell me what you’d like to correct.');
        return result;
      }
      if (arrival === latestTurn) await speak('You can ask for groceries or tell me what you would like to change in your check-in.');
      return { ok: true };
    }

    if (action?.name === 'complete_check_in') {
      for (const [question, status, quote] of [['feeling', args?.feelingStatus, args?.feelingQuote], ['plans', args?.plansStatus, args?.plansQuote]]) {
        if (['answered', 'skipped'].includes(status) && typeof quote === 'string' && !conversationAside(quote) && turns.some(turn => turn.role === 'user'
          && splitClauses(turn.text).some(clause => !conversationAside(clause) && includesQuote(clause, quote)))) {
          answers[question] = { status, quote };
        }
      }
    }
    const allowedSentiment = ['positive', 'negative', 'neutral', 'mixed', 'unclear'].includes(args?.sentiment) ? args.sentiment : null;
    const completed = await completeIfReady(allowedSentiment);
    if (completed?.ok) {
      await speak(completed.say);
      return completed;
    }
    if (completed && workflow.snapshot().error) {
      await speak('I couldn’t share the check-in just now. You can ask me to try again.');
      return completed;
    }
    const hint = inferred?.nextQuestion;
    if (arrival === latestTurn) {
      const prompt = nextPrompt() || (Object.hasOwn(QUESTION, hint) ? QUESTION[hint] : 'Could you tell me a little more about how you’re feeling and what you’re looking forward to?');
      await speak(prompt);
    }
    return completed ?? { ok: true };
  }

  function stop() {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal?.removeEventListener('abort', stop);
    turns = [];
    answers = {};
    readback = null;
    workflow.reset();
  }

  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();

  return {
    acceptTurn(text) {
      if (typeof text !== 'string' || !words(text)) return Promise.resolve({ ok: false });
      const arrival = ++latestTurn;
      return enqueue(() => processTurn(text.trim().slice(0, MAX_TURN_LENGTH), arrival));
    },
    completeReadback(id) {
      return enqueue(() => {
        if (readback?.id !== id || !workflow.markGroceryReadbackComplete(id)) return { ok: false };
        readback.complete = true;
        return { ok: true };
      });
    },
    confirmGroceries() {
      return enqueue(async () => {
        const result = await workflow.confirmGroceries({ signal: lifetime.signal });
        return result.items ? finishGroceries(result, `I’ve sent the list to ${caregiver}.`) : result;
      });
    },
    cancelGroceries() {
      return enqueue(async () => {
        if (!workflow.snapshot().groceryDraft) return { ok: false };
        return finishGroceries(workflow.cancelGroceries(), 'I’ve discarded the list.');
      });
    },
    stop,
  };
}
