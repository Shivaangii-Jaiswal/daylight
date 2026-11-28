import { createConversation } from './conversation.js';
import { createWorkflow } from './workflow.js';
import { startVoice } from './voice.js';

const $ = id => document.getElementById(id);
const family = location.pathname.replace(/\/$/, '') === '/family';
const zone = 'Asia/Singapore';

function setMessage(element, message) {
  element.hidden = !message;
  element.textContent = message || '';
}

function menu(open) {
  $('navigation').hidden = !open;
  document.querySelector('.menu-trigger').setAttribute('aria-expanded', String(open));
}

const menuTrigger = document.querySelector('.menu-trigger');
menuTrigger.addEventListener('click', () => menu($('navigation').hidden));
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.top-bar')) menu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('navigation').hidden) {
    menu(false);
    menuTrigger.focus();
  }
});
$('sharing-information').addEventListener('click', () => {
  menu(false);
  $('sharing-dialog').showModal();
});
$('sharing-dialog').addEventListener('close', () => menuTrigger.focus());
document.querySelector(`.navigation a[href="${family ? '/family' : '/'}"]`).setAttribute('aria-current', 'page');

function groceryItems(container, items) {
  container.replaceChildren();
  for (const item of items) {
    const row = $('grocery-item-template').content.firstElementChild.cloneNode(true);
    row.lastElementChild.textContent = item;
    container.append(row);
  }
}

function checkInCard(entry, title, emptyMessage = '') {
  const card = $('check-in-template').content.firstElementChild.cloneNode(true);
  card.querySelector('.card-title span').textContent = title;
  const sentiment = card.querySelector('.sentiment');
  sentiment.hidden = !entry;
  if (entry) {
    sentiment.textContent = entry.sentiment;
    sentiment.dataset.value = entry.sentiment;
    card.querySelector('.family-summary').textContent = entry.summary;
    setMessage(card.querySelector('.suggestion'), entry.suggestion);
  } else {
    const summary = card.querySelector('.family-summary');
    summary.className = 'message';
    summary.textContent = emptyMessage;
  }
  return card;
}

function dateLabel(input) {
  return new Intl.DateTimeFormat('en-SG', {
    timeZone: zone, day: 'numeric', month: 'short',
  }).format(new Date(input));
}

function groceryTime(request) {
  const date = new Date(request.createdAt);
  return Date.now() - date.getTime() < 60_000 ? 'Just now' : dateLabel(date);
}

function groceryCard(request) {
  const card = $('grocery-template').content.firstElementChild.cloneNode(true);
  if (!request) {
    card.querySelector('time').hidden = true;
    const empty = document.createElement('p');
    empty.className = 'message';
    empty.textContent = 'Confirmed grocery lists appear here.';
    card.append(empty);
    return card;
  }
  const time = card.querySelector('time');
  time.dateTime = request.createdAt;
  time.textContent = groceryTime(request);
  groceryItems(card.querySelector('ul'), request.items);
  return card;
}

function showFamily() {
  $('companion').hidden = true;
  $('family').hidden = false;
  $('view-link').href = '/';
  $('view-link').setAttribute('aria-label', 'Open companion view');
  $('view-link').querySelector('img').src = '/icons/house.svg';
  document.title = 'Family view · Daylight';

  let lastRecord;
  let active = true;
  function liveStatus(text) {
    $('live-status').dataset.live = String(text === 'Live');
    $('live-status').querySelector('b').textContent = text;
  }

  async function load() {
    if (!active) return;
    try {
      const response = await fetch('/api/caregiver', {
        cache: 'no-store', signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) throw new Error('Shared updates are unavailable. Retrying…');
      const record = await response.json();
      const fingerprint = JSON.stringify(record);
      if (lastRecord !== fingerprint) {
        const today = record.checkIns.find(entry => entry.date === record.today);
        $('today-check-in').replaceChildren(checkInCard(today, 'Daily check-in', 'Today’s check-in appears here when Auntie Mei finishes.'));
        $('family-groceries').replaceChildren(...(
          record.groceries.length ? record.groceries.map(groceryCard) : [groceryCard()]
        ));
        const history = record.checkIns.filter(entry => entry.id !== today?.id);
        const heading = document.createElement('h2');
        heading.className = 'section-title';
        heading.textContent = 'Check-in history';
        $('previous-check-ins').replaceChildren(...(history.length ? [
          heading,
          ...history.map(entry => checkInCard(entry, entry.date === record.today ? 'Earlier today' : 'Yesterday')),
        ] : []));
        lastRecord = fingerprint;
      } else {
        const timestamps = $('family-groceries').querySelectorAll('time[datetime]');
        for (const [index, request] of record.groceries.entries()) {
          const display = groceryTime(request);
          if (timestamps[index] && timestamps[index].textContent !== display) timestamps[index].textContent = display;
        }
      }
      liveStatus('Live');
      setMessage($('family-error'), '');
    } catch {
      liveStatus('Reconnecting');
      setMessage($('family-error'), 'Shared updates are temporarily unavailable. Daylight will reconnect automatically.');
    }
    if (active) setTimeout(load, 1800);
  }

  addEventListener('pagehide', () => { active = false; });
  addEventListener('pageshow', event => {
    if (event.persisted) {
      active = true;
      void load();
    }
  });
  void load();
}

function showCompanion() {
  const companion = $('companion');
  const robot = $('robot');
  const robotControl = $('robot-control');
  const correction = $('correction');
  const startHint = $('start-hint');
  const sessionTitle = new Intl.DateTimeFormat('en-SG', {
    timeZone: zone, hour: 'numeric', hourCycle: 'h23',
  }).formatToParts().find(part => part.type === 'hour').value;
  const hour = Number(sessionTitle);
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  $('greeting').replaceChildren(`${greeting},`, document.createElement('br'), 'Auntie Mei');

  let attempt;
  let renderedList;
  let renderedCheckIn;
  let renderedRequest;
  const captions = $('caption');
  const states = { connecting: 'Connecting', listening: 'Listening', speaking: 'Speaking', idle: 'Idle' };

  function renderWorkflow(state) {
    const list = state.groceryDraft?.items;
    $('grocery-review').hidden = !list;
    $('grocery-actions').hidden = !list;
    $('confirm-list').disabled = state.busy;
    $('cancel-groceries').disabled = state.busy;
    $('save-correction').disabled = state.busy;
    if (list && JSON.stringify(list) !== renderedList) {
      groceryItems($('draft-items'), list);
      renderedList = JSON.stringify(list);
    }
    setMessage($('grocery-sent'), state.groceryRequest ? 'Grocery list sent to Daniel.' : '');
    if (state.groceryRequest?.id !== renderedRequest && state.groceryRequest && attempt) {
      renderedRequest = state.groceryRequest.id;
      if (document.activeElement === $('confirm-list')) $('end-conversation').focus();
    }
    $('summary-review').hidden = !state.checkIn;
    if (state.checkIn && state.checkIn.id !== renderedCheckIn) {
      $('correction-form').hidden = true;
      $('edit-summary').hidden = false;
      renderedCheckIn = state.checkIn.id;
    }
    $('shared-summary').textContent = state.checkIn?.summary ?? '';
    setMessage($('workflow-error'), state.error);
  }

  const workflow = createWorkflow({ onChange: renderWorkflow });

  function renderVoice(state) {
    const active = state !== 'idle';
    companion.classList.toggle('active', active);
    companion.dataset.state = state;
    robotControl.disabled = active;
    robot.src = `/assets/robot-${state === 'connecting' ? 'idle' : state}.webp`;
    $('greeting').hidden = active;
    $('voice-state-text').textContent = states[state];
    $('status-icon').src = state === 'speaking' ? '/icons/speaker-high.svg' : '/icons/microphone.svg';
    startHint.hidden = active;
    $('sharing-note').hidden = active;
    $('conversation').hidden = !active;
  }

  function stop(message = '', moveFocus = true) {
    const current = attempt;
    attempt = null;
    current?.controller.abort();
    current?.conversation?.stop();
    setMessage(captions, '');
    renderVoice('idle');
    setMessage($('idle-error'), message);
    if (moveFocus) robotControl.focus({ preventScroll: true });
  }

  async function begin() {
    if (attempt) return;
    const current = { controller: new AbortController() };
    attempt = current;
    setMessage($('idle-error'), '');
    renderVoice('connecting');
    try {
      workflow.reset();
      const context = await workflow.loadContext();
      if (attempt !== current) return;
      current.conversation = createConversation({
        workflow,
        context,
        signal: current.controller.signal,
        async say(text, metadata) {
          const channel = await current.start;
          if (attempt === current) return channel.say(text, metadata);
          return false;
        },
        onError(message) {
          if (attempt === current) setMessage($('workflow-error'), message);
        },
      });
      current.start = startVoice({
        greeting: `${greeting}, Auntie Mei. How are you feeling today?`,
        signal: current.controller.signal,
        onState(state) {
          if (attempt === current && state !== 'idle') renderVoice(state);
        },
        onCaption({ role, text, final }) {
          if (attempt !== current || !text) return;
          setMessage(captions, text);
          if (role === 'user' && final) void current.conversation.acceptTurn(text);
        },
        onReadbackComplete(readbackId) {
          if (attempt === current) void current.conversation.completeReadback(readbackId);
        },
        onPlaybackError(message) {
          if (attempt === current) setMessage($('workflow-error'), message);
        },
        onError(error) {
          if (attempt === current) stop(error?.message || 'Voice could not connect. Tap the robot to try again.');
        },
      });
      await current.start;
    } catch (error) {
      if (attempt === current) stop(error?.message || 'Voice could not connect. Tap the robot to try again.');
    }
  }

  robotControl.addEventListener('click', () => void begin());
  $('end-conversation').addEventListener('click', () => stop());
  addEventListener('pagehide', () => stop('', false));
  $('confirm-list').addEventListener('click', async () => {
    const current = attempt;
    const result = await current?.conversation?.confirmGroceries();
    if (attempt === current && result?.ok && !workflow.snapshot().groceryDraft) {
      $('end-conversation').focus();
    }
  });
  $('cancel-groceries').addEventListener('click', async () => {
    const current = attempt;
    const result = await current?.conversation?.cancelGroceries();
    if (attempt === current && result?.ok && !workflow.snapshot().groceryDraft) {
      $('end-conversation').focus();
    }
  });
  $('edit-summary').addEventListener('click', () => {
    correction.value = $('shared-summary').textContent;
    $('correction-form').hidden = false;
    $('edit-summary').hidden = true;
    correction.focus();
  });
  $('cancel-correction').addEventListener('click', () => {
    $('correction-form').hidden = true;
    $('edit-summary').hidden = false;
    $('edit-summary').focus();
  });
  $('correction-form').addEventListener('submit', async event => {
    event.preventDefault();
    if ((await workflow.correctCheckIn(correction.value))?.ok) {
      $('cancel-correction').click();
    }
  });
}

if (family) showFamily();
else showCompanion();
