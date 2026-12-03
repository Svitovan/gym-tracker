import type {
  ActiveSession,
  Exercise,
  Workout,
  WorkoutSet,
  SetType,
  WorkoutHistory,
} from '../types/workout.ts';
import {
  getActiveSession,
  saveActiveSession,
  clearActiveSession,
  getWorkoutById,
  completeWorkoutSession,
  recordCustomExercise,
  getLastPerformanceForExercise,
  searchCustomExercises,
} from '../db/index.ts';
import { unlockAudioContext } from '../services/sound.ts';
import { triggerTimerDoneFeedback } from '../services/feedback.ts';
import { showRestFinishedNotification } from '../services/notifications.ts';
import { requestWakeLock, releaseWakeLock } from '../services/wakeLock.ts';
import { generateUUID } from '../utils/uuid.ts';
import { showToast } from './Toast.ts';
import { exportWorkoutHistoryToMarkdown } from '../services/markdownExport.ts';

export class WorkoutSessionView {
  private container: HTMLElement;
  private session!: ActiveSession;
  private onFinishCallback: () => void;

  private elapsedInterval: number | null = null;
  private timerInterval: number | null = null;
  private undoTimer: number | null = null;
  private lastCompletedSetRef: { exIndex: number; setIndex: number } | null = null;
  private savedNavScrollLeft = 0;

  constructor(container: HTMLElement, options: { onFinish: () => void }) {
    this.container = container;
    this.onFinishCallback = options.onFinish;
  }

  public async start(workoutId?: string): Promise<void> {
    // Unlock Audio Context & Screen Wake Lock
    await unlockAudioContext();
    await requestWakeLock();

    // 1. Check for existing active session to restore
    const existing = await getActiveSession();
    if (existing) {
      this.session = existing;
    } else {
      // Create new session from template
      const now = Date.now();
      let title = 'Free Workout';
      let exercises: Exercise[] = [];

      if (workoutId) {
        const template = await getWorkoutById(workoutId);
        if (template) {
          title = template.title;
          // Deep clone exercises and reset transient session fields
          exercises = (JSON.parse(JSON.stringify(template.exercises)) as Exercise[]).map(
            (ex, idx) => ({
              ...ex,
              order_index: idx,
              previous_performance: null,
              sets: ex.sets.map((s, sIdx) => ({
                ...s,
                set_number: sIdx + 1,
                is_completed: false,
              })),
            })
          );
        }
      }

      // If empty, add a default starting exercise
      if (exercises.length === 0) {
        exercises = [
          {
            id: generateUUID(),
            name: 'Barbell Bench Press',
            order_index: 0,
            default_rest_sec: 90,
            notes: '',
            previous_performance: null,
            sets: [
              {
                id: generateUUID(),
                set_number: 1,
                type: 'normal',
                target_weight: 40,
                actual_weight: 40,
                target_reps: 10,
                actual_reps: 10,
                is_completed: false,
                custom_rest_sec: null,
              },
            ],
          },
        ];
      }

      // Load previous performance ghost data for each exercise
      for (const ex of exercises) {
        if (!ex.previous_performance && ex.name) {
          ex.previous_performance = await getLastPerformanceForExercise(ex.name);
        }
      }

      this.session = {
        id: 'active',
        workout_id: workoutId || null,
        title,
        started_at: now,
        exercises,
        active_exercise_index: 0,
        active_set_index: 0,
        timer: null,
      };

      await saveActiveSession(this.session);
    }

    this.startTimers();
    this.render();
  }

  private readonly handleTimerVisibility = (): void => {
    if (document.visibilityState === 'visible') this.updateRestTimerTick();
  };

  private readonly handleTimerPageShow = (): void => {
    this.updateRestTimerTick();
  };

  private startTimers(): void {
    document.addEventListener('visibilitychange', this.handleTimerVisibility);
    window.addEventListener('pageshow', this.handleTimerPageShow);
    // 1. Elapsed workout timer
    this.elapsedInterval = window.setInterval(() => {
      const elapsedEl = document.getElementById('session-elapsed-display');
      if (elapsedEl) {
        elapsedEl.textContent = this.formatDuration(Date.now() - this.session.started_at);
      }
    }, 1000);

    // 2. Rest timer interval
    this.timerInterval = window.setInterval(() => {
      this.updateRestTimerTick();
    }, 250);
  }

  private updateRestTimerTick(): void {
    if (!this.session.timer || !this.session.timer.is_running) return;

    const remainingMs = this.session.timer.end_timestamp - Date.now();
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));

    const digitsEl = document.getElementById('rest-timer-digits');
    const fillEl = document.getElementById('rest-progress-fill');

    if (digitsEl) {
      digitsEl.textContent = this.formatRestTime(remainingSec);
    }

    if (fillEl && this.session.timer.duration_sec > 0) {
      const progressPercent = Math.min(
        100,
        Math.max(0, ((this.session.timer.duration_sec - remainingSec) / this.session.timer.duration_sec) * 100)
      );
      fillEl.style.width = `${progressPercent}%`;
    }

    // Timer Finished!
    if (remainingMs <= 0) {
      const deadline = this.session.timer.end_timestamp;
      // Mark stopped synchronously before any feedback or async work.
      this.session.timer.is_running = false;
      void saveActiveSession(this.session).catch((err) => {
        console.error('[Timer] Could not save completed timer:', err);
        showToast('Could not save timer state. Workout recovery may be outdated.', 'error');
      });

      void showRestFinishedNotification(this.session.started_at, deadline);

      // Trigger multi-sensory notification
      triggerTimerDoneFeedback();
      showToast('Rest finished! Time for next set', 'info');

      // Re-render rest timer widget
      this.renderRestTimerWidget();
    }
  }

  private startRestTimer(seconds: number): void {
    const end = Date.now() + seconds * 1000;
    this.session.timer = {
      end_timestamp: end,
      duration_sec: seconds,
      is_running: true,
    };
    saveActiveSession(this.session);
    this.renderRestTimerWidget();
  }

  private adjustRestTimer(deltaSec: number): void {
    if (!this.session.timer || !this.session.timer.is_running) return;
    this.session.timer.end_timestamp += deltaSec * 1000;
    if (deltaSec > 0) {
      this.session.timer.duration_sec += deltaSec;
    }
    saveActiveSession(this.session);
    this.updateRestTimerTick();
  }

  private skipRestTimer(): void {
    if (this.session.timer) {
      this.session.timer.is_running = false;
      saveActiveSession(this.session);
      this.renderRestTimerWidget();
    }
  }

  public render(): void {
    const existingNavTabs = this.container.querySelector('.exercise-nav-tabs');
    if (existingNavTabs) {
      this.savedNavScrollLeft = existingNavTabs.scrollLeft;
    }

    this.container.innerHTML = '';

    const root = document.createElement('div');
    root.className = 'session-root';

    // 1. Top Bar
    const topBar = document.createElement('div');
    topBar.className = 'session-topbar';

    const leftBox = document.createElement('div');
    leftBox.style.display = 'flex';
    leftBox.style.alignItems = 'center';
    leftBox.style.gap = '10px';

    const timerBadge = document.createElement('div');
    timerBadge.className = 'session-elapsed-timer';
    timerBadge.innerHTML = `
      <span class="timer-dot"></span>
      <span id="session-elapsed-display">${this.formatDuration(Date.now() - this.session.started_at)}</span>
    `;
    leftBox.appendChild(timerBadge);

    const finishTopBtn = document.createElement('button');
    finishTopBtn.className = 'btn-secondary';
    finishTopBtn.style.minHeight = '38px';
    finishTopBtn.style.padding = '0 14px';
    finishTopBtn.textContent = 'Finish';
    finishTopBtn.addEventListener('click', () => this.showFinishModal());

    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-icon-danger';
    closeBtn.title = 'Close & delete workout session';
    closeBtn.style.width = '38px';
    closeBtn.style.height = '38px';
    closeBtn.innerHTML = `
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
        <line x1="18" y1="6" x2="6" y2="18"/>
        <line x1="6" y1="6" x2="18" y2="18"/>
      </svg>
    `;
    closeBtn.addEventListener('click', async () => {
      if (confirm('Close and delete this active workout session?')) {
        await clearActiveSession();
        this.dispose();
        this.onFinishCallback();
      }
    });

    const rightBox = document.createElement('div');
    rightBox.style.display = 'flex';
    rightBox.style.alignItems = 'center';
    rightBox.style.gap = '8px';
    rightBox.appendChild(finishTopBtn);
    rightBox.appendChild(closeBtn);

    topBar.appendChild(leftBox);
    topBar.appendChild(rightBox);
    root.appendChild(topBar);

    // 2. Rest Timer Widget Container
    const restTimerContainer = document.createElement('div');
    restTimerContainer.id = 'rest-timer-container';
    root.appendChild(restTimerContainer);

    // 3. Exercise Navigation Chips / Tabs
    const navTabs = document.createElement('div');
    navTabs.className = 'exercise-nav-tabs';
    this.session.exercises.forEach((ex, idx) => {
      const allDone = ex.sets.length > 0 && ex.sets.every((s) => s.is_completed);
      const isActive = idx === this.session.active_exercise_index;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `exercise-tab-chip ${isActive ? 'active' : ''} ${allDone ? 'completed' : ''}`;
      chip.innerHTML = `
        ${isActive ? '<span class="chip-active-dot"></span>' : ''}
        ${allDone ? '<span class="chip-check-icon">✓</span>' : ''}
        <span>${idx + 1}. ${escapeHtml(ex.name || 'Exercise')}</span>
      `;
      chip.addEventListener('click', () => {
        if (this.session.active_exercise_index === idx) {
          chip.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
          return;
        }
        this.session.active_exercise_index = idx;
        // Select first incomplete set in this exercise
        const firstIncomplete = ex.sets.findIndex((s) => !s.is_completed);
        this.session.active_set_index = firstIncomplete !== -1 ? firstIncomplete : 0;
        void saveActiveSession(this.session).catch(() => {
          showToast('Could not save the active exercise. Please try again.', 'error');
        });

        navTabs.querySelector('.exercise-tab-chip.active')?.classList.remove('active');
        navTabs.querySelector('.chip-active-dot')?.remove();
        chip.classList.add('active');
        const activeDot = document.createElement('span');
        activeDot.className = 'chip-active-dot';
        chip.prepend(activeDot);

        root.querySelector('.session-exercise-card')?.replaceWith(this.createExerciseCard(ex));
        root.querySelector('.session-bottom-bar')?.replaceWith(this.createBottomActionBar());
        chip.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      });
      navTabs.appendChild(chip);
    });

    navTabs.addEventListener(
      'scroll',
      () => {
        this.savedNavScrollLeft = navTabs.scrollLeft;
      },
      { passive: true }
    );

    root.appendChild(navTabs);

    root.appendChild(this.createAddExerciseControl());

    // 4. Focus Exercise Card
    const currentEx = this.session.exercises[this.session.active_exercise_index] || this.session.exercises[0];
    if (currentEx) {
      const exCard = this.createExerciseCard(currentEx);
      root.appendChild(exCard);
    }

    // 5. Fixed Bottom Action Bar
    const bottomBar = this.createBottomActionBar();
    root.appendChild(bottomBar);

    this.container.appendChild(root);

    // Restore scroll position immediately so there is no visual jump to start
    if (this.savedNavScrollLeft > 0) {
      navTabs.scrollLeft = this.savedNavScrollLeft;
    }

    // Smoothly center the active exercise chip into view
    requestAnimationFrame(() => {
      const activeChip = navTabs.children[this.session.active_exercise_index] as HTMLElement | undefined;
      if (activeChip) {
        activeChip.scrollIntoView({
          behavior: 'smooth',
          inline: 'center',
          block: 'nearest',
        });
      }
    });

    // Initial render of rest timer widget if active
    this.renderRestTimerWidget();
  }

  private createAddExerciseControl(): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'session-add-exercise';

    const openButton = document.createElement('button');
    openButton.type = 'button';
    openButton.className = 'btn-secondary session-add-exercise-open';
    openButton.textContent = '+ Add exercise';
    wrapper.appendChild(openButton);

    const form = document.createElement('form');
    form.className = 'session-add-exercise-form';
    form.hidden = true;

    const label = document.createElement('label');
    label.htmlFor = 'session-new-exercise-name';
    label.textContent = 'Exercise name';
    const input = document.createElement('input');
    input.id = 'session-new-exercise-name';
    input.className = 'exercise-name-input';
    input.type = 'text';
    input.placeholder = 'Search or enter a name';
    input.autocomplete = 'off';
    input.required = true;

    const suggestions = document.createElement('div');
    suggestions.className = 'session-add-exercise-suggestions';
    suggestions.setAttribute('aria-label', 'Suggested exercises');

    const actions = document.createElement('div');
    actions.className = 'session-add-exercise-actions';
    const addButton = document.createElement('button');
    addButton.type = 'submit';
    addButton.className = 'btn-cyan';
    addButton.textContent = 'Add exercise';
    const cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'btn-secondary';
    cancelButton.textContent = 'Cancel';
    actions.append(addButton, cancelButton);
    form.append(label, input, suggestions, actions);
    wrapper.appendChild(form);

    let selectedRest = 90;
    let searchVersion = 0;
    const updateSuggestions = async (): Promise<void> => {
      const version = ++searchVersion;
      try {
        const results = await searchCustomExercises(input.value);
        if (version !== searchVersion || !form.isConnected || form.hidden) return;
        suggestions.replaceChildren();
        for (const result of results) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'session-add-exercise-suggestion';
          button.textContent = result.name;
          button.addEventListener('click', () => {
            input.value = result.name;
            selectedRest = result.default_rest_sec;
            searchVersion++;
            suggestions.replaceChildren();
            input.focus();
          });
          suggestions.appendChild(button);
        }
      } catch {
        if (version === searchVersion && form.isConnected) {
          showToast('Could not load exercise suggestions.', 'error');
        }
      }
    };

    openButton.addEventListener('click', () => {
      openButton.hidden = true;
      form.hidden = false;
      input.focus();
      void updateSuggestions();
    });
    cancelButton.addEventListener('click', () => {
      searchVersion++;
      form.hidden = true;
      openButton.hidden = false;
      openButton.focus();
    });
    input.addEventListener('input', () => {
      selectedRest = 90;
      void updateSuggestions();
    });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const name = input.value.trim();
      if (!name) {
        input.focus();
        return;
      }
      addButton.disabled = true;
      cancelButton.disabled = true;
      input.disabled = true;

      let previousPerformance: Exercise['previous_performance'] = null;
      try {
        previousPerformance = await getLastPerformanceForExercise(name);
      } catch {
        showToast('Could not load previous performance.', 'error');
      }
      if (!form.isConnected) return;

      const exercise: Exercise = {
        id: generateUUID(),
        name,
        order_index: this.session.exercises.length,
        default_rest_sec: selectedRest,
        notes: '',
        previous_performance: previousPerformance,
        sets: [{
          id: generateUUID(), set_number: 1, type: 'normal',
          target_weight: 0, actual_weight: 0, target_reps: 10, actual_reps: 10,
          is_completed: false, custom_rest_sec: null,
        }],
      };
      this.session.exercises.push(exercise);
      this.session.active_exercise_index = this.session.exercises.length - 1;
      this.session.active_set_index = 0;
      this.render();
      try {
        await saveActiveSession(this.session);
      } catch {
        showToast('Could not save the exercise. Your workout is still open; try another change to save it.', 'error');
        return;
      }
      try {
        await recordCustomExercise(name, selectedRest);
      } catch {
        showToast('Exercise saved, but could not update suggestions.', 'error');
      }
    });

    return wrapper;
  }

  private renderRestTimerWidget(): void {
    const container = document.getElementById('rest-timer-container');
    if (!container) return;

    container.innerHTML = '';
    if (!this.session.timer || !this.session.timer.is_running) return;

    const remainingSec = Math.max(0, Math.ceil((this.session.timer.end_timestamp - Date.now()) / 1000));

    const widget = document.createElement('div');
    widget.className = 'rest-timer-widget';

    widget.innerHTML = `
      <div class="rest-timer-header">
        <span class="tag">Rest between sets</span>
        <button class="btn-ghost" id="btn-skip-rest" style="padding:0 4px;font-size:0.8rem;color:var(--accent-cyan);">
          Skip ✕
        </button>
      </div>
      <div class="rest-timer-display">
        <span class="rest-timer-digits" id="rest-timer-digits">${this.formatRestTime(remainingSec)}</span>
        <span class="rest-timer-unit">sec</span>
      </div>
      <div class="rest-progress-bar-bg">
        <div class="rest-progress-bar-fill" id="rest-progress-fill" style="width: 0%;"></div>
      </div>
    `;

    const controls = document.createElement('div');
    controls.className = 'rest-timer-controls';

    const btnMinus15 = document.createElement('button');
    btnMinus15.className = 'rest-control-btn';
    btnMinus15.textContent = '-15 sec';
    btnMinus15.addEventListener('click', () => this.adjustRestTimer(-15));

    const btnPlus30 = document.createElement('button');
    btnPlus30.className = 'rest-control-btn';
    btnPlus30.textContent = '+30 sec';
    btnPlus30.addEventListener('click', () => this.adjustRestTimer(30));

    const btnSkip = document.createElement('button');
    btnSkip.className = 'rest-control-btn rest-control-skip';
    btnSkip.textContent = 'Next Set ➔';
    btnSkip.addEventListener('click', () => this.skipRestTimer());

    controls.appendChild(btnMinus15);
    controls.appendChild(btnPlus30);
    controls.appendChild(btnSkip);
    widget.appendChild(controls);

    container.appendChild(widget);

    // Bind header skip button
    const headerSkip = widget.querySelector('#btn-skip-rest');
    if (headerSkip) {
      headerSkip.addEventListener('click', () => this.skipRestTimer());
    }

    this.updateRestTimerTick();
  }

  private createExerciseCard(exercise: Exercise): HTMLElement {
    const card = document.createElement('div');
    card.className = 'card session-exercise-card';
    card.style.marginBottom = '20px';

    // Header
    const header = document.createElement('div');
    header.className = 'session-exercise-header';

    const infoBox = document.createElement('div');
    infoBox.className = 'session-exercise-header-info';

    const stepLabel = document.createElement('div');
    stepLabel.className = 'session-exercise-step-label';
    stepLabel.textContent = `EXERCISE ${this.session.active_exercise_index + 1} OF ${this.session.exercises.length}`;
    infoBox.appendChild(stepLabel);

    // Title View Row (Normal Mode)
    const titleRow = document.createElement('div');
    titleRow.className = 'session-exercise-title-row';

    const titleH2 = document.createElement('h2');
    titleH2.className = 'session-exercise-title';
    titleH2.textContent = exercise.name || 'Exercise';
    titleH2.title = 'Click to rename exercise';

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'session-rename-trigger-btn';
    renameBtn.title = 'Rename exercise';
    renameBtn.setAttribute('aria-label', 'Rename exercise');
    renameBtn.innerHTML = `
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
        <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
      </svg>
    `;

    titleRow.appendChild(titleH2);
    titleRow.appendChild(renameBtn);
    infoBox.appendChild(titleRow);

    // Rename Form Box (Edit Mode)
    const renameBox = document.createElement('div');
    renameBox.className = 'session-rename-box';
    renameBox.style.display = 'none';

    const renameForm = document.createElement('form');
    renameForm.className = 'session-rename-input-row';

    const nameWrapper = document.createElement('div');
    nameWrapper.className = 'exercise-name-wrapper session-rename-input-wrapper';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'exercise-name-input session-rename-input';
    nameInput.value = exercise.name || '';
    nameInput.placeholder = 'Exercise name...';
    nameInput.autocomplete = 'off';
    nameInput.spellcheck = false;

    const dropdown = document.createElement('div');
    dropdown.className = 'autocomplete-dropdown';
    dropdown.style.display = 'none';

    nameWrapper.appendChild(nameInput);
    nameWrapper.appendChild(dropdown);
    renameForm.appendChild(nameWrapper);

    const actionsBox = document.createElement('div');
    actionsBox.className = 'session-rename-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn-primary session-rename-action-btn';
    saveBtn.title = 'Save';
    saveBtn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
    `;

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn-secondary session-rename-action-btn';
    cancelBtn.title = 'Cancel';
    cancelBtn.innerHTML = `
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"/>
        <line x1="6" y1="6" x2="18" y2="18"/>
      </svg>
    `;

    actionsBox.appendChild(saveBtn);
    actionsBox.appendChild(cancelBtn);
    renameForm.appendChild(actionsBox);
    renameBox.appendChild(renameForm);
    infoBox.appendChild(renameBox);

    // Dropdown / quick menu for dynamic edits (on the fly)
    const addSetQuick = document.createElement('button');
    addSetQuick.className = 'btn-secondary';
    addSetQuick.style.fontSize = '0.8rem';
    addSetQuick.style.minHeight = '36px';
    addSetQuick.innerHTML = `+ Set`;
    addSetQuick.addEventListener('click', () => this.addSetToCurrentExercise());

    header.appendChild(infoBox);
    header.appendChild(addSetQuick);
    card.appendChild(header);

    // Autocomplete & Rename logic
    const showSuggestions = async (query: string) => {
      const results = await searchCustomExercises(query);
      if (results.length === 0) {
        dropdown.style.display = 'none';
        return;
      }
      dropdown.innerHTML = '';
      results.forEach((item) => {
        const row = document.createElement('div');
        row.className = 'autocomplete-item';
        row.innerHTML = `
          <span>${escapeHtml(item.name)}</span>
          <span class="rest-hint">rest ${item.default_rest_sec}s</span>
        `;
        row.addEventListener('mousedown', async (e) => {
          e.preventDefault();
          dropdown.style.display = 'none';
          await applyNewExerciseName(item.name, item.default_rest_sec);
        });
        dropdown.appendChild(row);
      });
      dropdown.style.display = 'block';
    };

    const enterEditMode = () => {
      titleRow.style.display = 'none';
      renameBox.style.display = 'flex';
      addSetQuick.style.display = 'none';
      nameInput.value = exercise.name || '';
      nameInput.focus();
      nameInput.select();
      showSuggestions(nameInput.value);
    };

    const exitEditMode = () => {
      dropdown.style.display = 'none';
      renameBox.style.display = 'none';
      titleRow.style.display = 'flex';
      addSetQuick.style.display = '';
    };

    titleH2.addEventListener('click', enterEditMode);
    renameBtn.addEventListener('click', enterEditMode);
    cancelBtn.addEventListener('click', exitEditMode);

    nameInput.addEventListener('input', () => {
      showSuggestions(nameInput.value);
    });

    nameInput.addEventListener('focus', () => {
      showSuggestions(nameInput.value);
    });

    nameInput.addEventListener('blur', () => {
      setTimeout(() => {
        dropdown.style.display = 'none';
      }, 200);
    });

    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        exitEditMode();
      }
    });

    const applyNewExerciseName = async (newName: string, newDefaultRestSec?: number) => {
      const trimmed = newName.trim();
      if (!trimmed) {
        showToast('Exercise name cannot be empty', 'error');
        return;
      }

      if (trimmed === exercise.name) {
        exitEditMode();
        return;
      }

      exercise.name = trimmed;
      if (newDefaultRestSec) {
        exercise.default_rest_sec = newDefaultRestSec;
      }

      // Update ghost data for the newly chosen exercise name
      exercise.previous_performance = await getLastPerformanceForExercise(trimmed);

      // Record to custom exercises for future quick autocomplete
      await recordCustomExercise(trimmed, exercise.default_rest_sec);

      // Save the active session
      await saveActiveSession(this.session);

      showToast(`Exercise renamed to "${trimmed}"`, 'success');

      // Re-render to refresh card, ghost performance hint, and navigation chips
      this.render();
    };

    renameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await applyNewExerciseName(nameInput.value);
    });

    // Previous performance hint (Ghost Data)
    if (exercise.previous_performance) {
      const ghostBox = document.createElement('div');
      ghostBox.className = 'ghost-performance-box';
      ghostBox.innerHTML = `
        <span class="icon">⏱</span>
        <span>Last time (${exercise.previous_performance.date}): <strong>${escapeHtml(
        exercise.previous_performance.summary
      )}</strong></span>
      `;
      card.appendChild(ghostBox);
    }

    // Exercise Notes box (prominent & editable during workout)
    const notesBox = document.createElement('div');
    notesBox.className = 'session-exercise-notes-box';
    notesBox.innerHTML = `
      <span style="font-size: 0.95rem; user-select: none;">💡</span>
      <input
        type="text"
        class="session-exercise-notes-input"
        placeholder="Exercise notes (grip, seat height)..."
        value="${escapeHtml(exercise.notes || '')}"
      />
    `;
    const notesInput = notesBox.querySelector('input') as HTMLInputElement;
    notesInput.addEventListener('input', () => {
      exercise.notes = notesInput.value;
      saveActiveSession(this.session);
    });
    card.appendChild(notesBox);

    // Sets List
    const setsContainer = document.createElement('div');
    setsContainer.className = 'sets-container';

    exercise.sets.forEach((set, sIdx) => {
      const row = this.createSessionSetRow(exercise, set, sIdx);
      setsContainer.appendChild(row);
    });

    card.appendChild(setsContainer);

    return card;
  }

  private createSessionSetRow(exercise: Exercise, set: WorkoutSet, setIndex: number): HTMLElement {
    const row = document.createElement('div');
    const isActive = setIndex === this.session.active_set_index;
    row.className = `session-set-row ${isActive ? 'active' : ''} ${set.is_completed ? 'completed' : ''}`;

    // Click row to focus
    row.addEventListener('click', (e) => {
      // Don't trigger if clicked a button or input directly
      if ((e.target as HTMLElement).tagName === 'BUTTON' || (e.target as HTMLElement).tagName === 'INPUT') {
        return;
      }
      this.session.active_set_index = setIndex;
      saveActiveSession(this.session);
      this.render();
    });

    // 1. Completion indicator / Check circle
    const checkBtn = document.createElement('button');
    checkBtn.type = 'button';
    checkBtn.className = 'session-set-check';
    checkBtn.innerHTML = set.is_completed ? '✓' : `${setIndex + 1}`;
    checkBtn.title = set.is_completed ? 'Uncheck set' : 'Mark as completed';
    checkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleSetCompletion(exercise, set, setIndex);
    });
    row.appendChild(checkBtn);

    // 2. Set Type Badge
    const typeBadge = document.createElement('div');
    typeBadge.className = `set-type-badge type-${set.type}`;
    typeBadge.textContent = this.getTypeLabel(set.type);
    typeBadge.addEventListener('click', (e) => {
      e.stopPropagation();
      set.type = this.cycleSetType(set.type);
      typeBadge.className = `set-type-badge type-${set.type}`;
      typeBadge.textContent = this.getTypeLabel(set.type);
      saveActiveSession(this.session);
    });
    row.appendChild(typeBadge);

    // 3. Weight Steppers
    const weightBox = document.createElement('div');
    weightBox.className = 'stepper-box';

    const weightMain = document.createElement('div');
    weightMain.className = 'stepper-main';

    const wMinus = document.createElement('button');
    wMinus.type = 'button';
    wMinus.className = 'stepper-btn';
    wMinus.textContent = '-';
    wMinus.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_weight = Math.max(0, roundToHalf((set.actual_weight || set.target_weight) - 2.5));
      wInput.value = `${set.actual_weight}`;
      saveActiveSession(this.session);
    });

    const wInput = document.createElement('input');
    wInput.type = 'number';
    wInput.className = 'stepper-val-input';
    wInput.value = `${set.actual_weight || set.target_weight}`;
    wInput.step = '0.5';
    wInput.addEventListener('click', (e) => e.stopPropagation());
    wInput.addEventListener('change', () => {
      const val = parseFloat(wInput.value);
      set.actual_weight = isNaN(val) ? 0 : Math.max(0, val);
      saveActiveSession(this.session);
    });

    const wPlus = document.createElement('button');
    wPlus.type = 'button';
    wPlus.className = 'stepper-btn';
    wPlus.textContent = '+';
    wPlus.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_weight = roundToHalf((set.actual_weight || set.target_weight) + 2.5);
      wInput.value = `${set.actual_weight}`;
      saveActiveSession(this.session);
    });

    weightMain.appendChild(wMinus);
    weightMain.appendChild(wInput);
    weightMain.appendChild(wPlus);

    // Quick steppers
    const wQuick = document.createElement('div');
    wQuick.className = 'stepper-quick-row';

    const qM5 = document.createElement('button');
    qM5.type = 'button';
    qM5.className = 'stepper-quick-btn';
    qM5.textContent = '-5';
    qM5.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_weight = Math.max(0, roundToHalf((set.actual_weight || set.target_weight) - 5));
      wInput.value = `${set.actual_weight}`;
      saveActiveSession(this.session);
    });

    const qP1 = document.createElement('button');
    qP1.type = 'button';
    qP1.className = 'stepper-quick-btn';
    qP1.textContent = '+1';
    qP1.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_weight = roundToHalf((set.actual_weight || set.target_weight) + 1);
      wInput.value = `${set.actual_weight}`;
      saveActiveSession(this.session);
    });

    const qP5 = document.createElement('button');
    qP5.type = 'button';
    qP5.className = 'stepper-quick-btn';
    qP5.textContent = '+5';
    qP5.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_weight = roundToHalf((set.actual_weight || set.target_weight) + 5);
      wInput.value = `${set.actual_weight}`;
      saveActiveSession(this.session);
    });

    wQuick.appendChild(qM5);
    wQuick.appendChild(qP1);
    wQuick.appendChild(qP5);

    const wLabel = document.createElement('div');
    wLabel.className = 'stepper-label';
    wLabel.textContent = 'kg';

    weightBox.appendChild(weightMain);
    weightBox.appendChild(wQuick);
    weightBox.appendChild(wLabel);
    row.appendChild(weightBox);

    // 4. Reps Steppers
    const repsBox = document.createElement('div');
    repsBox.className = 'stepper-box';

    const rMain = document.createElement('div');
    rMain.className = 'stepper-main';

    const rMinus = document.createElement('button');
    rMinus.type = 'button';
    rMinus.className = 'stepper-btn';
    rMinus.textContent = '-';
    rMinus.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_reps = Math.max(1, (set.actual_reps || set.target_reps) - 1);
      rInput.value = `${set.actual_reps}`;
      saveActiveSession(this.session);
    });

    const rInput = document.createElement('input');
    rInput.type = 'number';
    rInput.className = 'stepper-val-input';
    rInput.value = `${set.actual_reps || set.target_reps}`;
    rInput.min = '1';
    rInput.addEventListener('click', (e) => e.stopPropagation());
    rInput.addEventListener('change', () => {
      const val = parseInt(rInput.value, 10);
      set.actual_reps = isNaN(val) ? 1 : Math.max(1, val);
      saveActiveSession(this.session);
    });

    const rPlus = document.createElement('button');
    rPlus.type = 'button';
    rPlus.className = 'stepper-btn';
    rPlus.textContent = '+';
    rPlus.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_reps = (set.actual_reps || set.target_reps) + 1;
      rInput.value = `${set.actual_reps}`;
      saveActiveSession(this.session);
    });

    rMain.appendChild(rMinus);
    rMain.appendChild(rInput);
    rMain.appendChild(rPlus);

    // Quick steppers for reps
    const rQuick = document.createElement('div');
    rQuick.className = 'stepper-quick-row';

    const rQM1 = document.createElement('button');
    rQM1.type = 'button';
    rQM1.className = 'stepper-quick-btn';
    rQM1.textContent = '-1';
    rQM1.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_reps = Math.max(1, (set.actual_reps || set.target_reps) - 1);
      rInput.value = `${set.actual_reps}`;
      saveActiveSession(this.session);
    });

    const rQP1 = document.createElement('button');
    rQP1.type = 'button';
    rQP1.className = 'stepper-quick-btn';
    rQP1.textContent = '+1';
    rQP1.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_reps = (set.actual_reps || set.target_reps) + 1;
      rInput.value = `${set.actual_reps}`;
      saveActiveSession(this.session);
    });

    const rQP2 = document.createElement('button');
    rQP2.type = 'button';
    rQP2.className = 'stepper-quick-btn';
    rQP2.textContent = '+2';
    rQP2.addEventListener('click', (e) => {
      e.stopPropagation();
      set.actual_reps = (set.actual_reps || set.target_reps) + 2;
      rInput.value = `${set.actual_reps}`;
      saveActiveSession(this.session);
    });

    rQuick.appendChild(rQM1);
    rQuick.appendChild(rQP1);
    rQuick.appendChild(rQP2);

    const rLabel = document.createElement('div');
    rLabel.className = 'stepper-label';
    rLabel.textContent = 'reps';

    repsBox.appendChild(rMain);
    repsBox.appendChild(rQuick);
    repsBox.appendChild(rLabel);
    row.appendChild(repsBox);

    // 5. Delete set button (if more than 1 set)
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-icon-danger session-set-del-btn';
    delBtn.innerHTML = `
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    `;
    delBtn.title = 'Delete set';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.deleteSet(exercise, set.id);
    });
    row.appendChild(delBtn);

    return row;
  }

  /* ==================== BOTTOM ACTION BAR ==================== */

  private createBottomActionBar(): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'session-bottom-bar';

    const currentEx = this.session.exercises[this.session.active_exercise_index];
    const currentSet = currentEx?.sets[this.session.active_set_index];

    const allExercisesCompleted = this.session.exercises.every((ex) =>
      ex.sets.every((s) => s.is_completed)
    );

    const finishSetBtn = document.createElement('button');
    finishSetBtn.className = `btn-finish-set ${allExercisesCompleted ? 'all-done' : ''}`;

    if (allExercisesCompleted) {
      finishSetBtn.innerHTML = `
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span>FINISH WORKOUT</span>
      `;
      finishSetBtn.addEventListener('click', () => this.showFinishModal());
    } else {
      const setNum = (this.session.active_set_index || 0) + 1;
      finishSetBtn.innerHTML = `
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span>COMPLETE SET #${setNum}</span>
      `;
      finishSetBtn.addEventListener('click', () => {
        if (currentEx && currentSet) {
          this.completeCurrentSet(currentEx, currentSet);
        }
      });
    }

    bar.appendChild(finishSetBtn);
    return bar;
  }

  /* ==================== EXECUTION LOGIC ==================== */

  private completeCurrentSet(exercise: Exercise, set: WorkoutSet): void {
    set.is_completed = true;
    if (!set.actual_weight) set.actual_weight = set.target_weight;
    if (!set.actual_reps) set.actual_reps = set.target_reps;

    // Save custom exercise usage
    if (exercise.name.trim()) {
      recordCustomExercise(exercise.name, exercise.default_rest_sec);
    }

    // Save ref for Undo
    this.lastCompletedSetRef = {
      exIndex: this.session.active_exercise_index,
      setIndex: this.session.active_set_index,
    };

    // Show Undo Snackbar
    this.showUndoSnackbar(exercise.name, set.set_number);

    // Start rest timer
    const restDuration = set.custom_rest_sec || exercise.default_rest_sec || 90;
    this.startRestTimer(restDuration);

    // Advance to next set or next exercise
    this.advanceToNextSet();

    saveActiveSession(this.session);
    this.render();
  }

  private toggleSetCompletion(exercise: Exercise, set: WorkoutSet, setIndex: number): void {
    set.is_completed = !set.is_completed;
    if (set.is_completed) {
      if (!set.actual_weight) set.actual_weight = set.target_weight;
      if (!set.actual_reps) set.actual_reps = set.target_reps;
      this.session.active_set_index = setIndex;
      this.startRestTimer(set.custom_rest_sec || exercise.default_rest_sec || 90);
    }
    saveActiveSession(this.session);
    this.render();
  }

  private advanceToNextSet(): void {
    const currentEx = this.session.exercises[this.session.active_exercise_index];
    if (!currentEx) return;

    // Look for next incomplete set in current exercise
    const nextSetIdx = currentEx.sets.findIndex(
      (s, idx) => idx > this.session.active_set_index && !s.is_completed
    );

    if (nextSetIdx !== -1) {
      this.session.active_set_index = nextSetIdx;
    } else {
      // Look for next exercise with incomplete sets
      const nextExIdx = this.session.exercises.findIndex(
        (ex, idx) => idx > this.session.active_exercise_index && ex.sets.some((s) => !s.is_completed)
      );

      if (nextExIdx !== -1) {
        this.session.active_exercise_index = nextExIdx;
        const firstIncomplete = this.session.exercises[nextExIdx].sets.findIndex((s) => !s.is_completed);
        this.session.active_set_index = firstIncomplete !== -1 ? firstIncomplete : 0;
      }
    }
  }

  private showUndoSnackbar(exerciseName: string, setNumber: number): void {
    // Clear previous undo timer
    if (this.undoTimer) {
      window.clearTimeout(this.undoTimer);
    }

    const existingBar = document.getElementById('session-undo-bar');
    if (existingBar) existingBar.remove();

    const snackbar = document.createElement('div');
    snackbar.id = 'session-undo-bar';
    snackbar.className = 'undo-snackbar';
    snackbar.innerHTML = `
      <span>${escapeHtml(exerciseName)}: set #${setNumber} completed</span>
      <button class="undo-btn" id="btn-undo-action">Undo</button>
    `;

    document.body.appendChild(snackbar);

    const undoBtn = snackbar.querySelector('#btn-undo-action');
    if (undoBtn) {
      undoBtn.addEventListener('click', () => {
        this.undoLastCompletion();
        snackbar.remove();
      });
    }

    this.undoTimer = window.setTimeout(() => {
      snackbar.remove();
      this.lastCompletedSetRef = null;
    }, 5500);
  }

  private undoLastCompletion(): void {
    if (!this.lastCompletedSetRef) return;

    const { exIndex, setIndex } = this.lastCompletedSetRef;
    const targetEx = this.session.exercises[exIndex];
    if (targetEx && targetEx.sets[setIndex]) {
      targetEx.sets[setIndex].is_completed = false;
      this.session.active_exercise_index = exIndex;
      this.session.active_set_index = setIndex;

      // Cancel rest timer if it was running
      if (this.session.timer) {
        this.session.timer.is_running = false;
      }

      saveActiveSession(this.session);
      this.render();
      showToast('Set completion undone', 'info');
    }

    this.lastCompletedSetRef = null;
  }

  /* ==================== ON-THE-FLY EDITS ==================== */

  private addSetToCurrentExercise(): void {
    const ex = this.session.exercises[this.session.active_exercise_index];
    if (!ex) return;

    const last = ex.sets[ex.sets.length - 1];
    const newSet: WorkoutSet = {
      id: generateUUID(),
      set_number: ex.sets.length + 1,
      type: last ? last.type : 'normal',
      target_weight: last ? last.actual_weight || last.target_weight : 40,
      actual_weight: last ? last.actual_weight || last.target_weight : 40,
      target_reps: last ? last.actual_reps || last.target_reps : 10,
      actual_reps: last ? last.actual_reps || last.target_reps : 10,
      is_completed: false,
      custom_rest_sec: null,
    };

    ex.sets.push(newSet);
    this.session.active_set_index = ex.sets.length - 1;
    saveActiveSession(this.session);
    this.render();
    showToast(`Added set #${newSet.set_number}`, 'success');
  }

  private deleteSet(exercise: Exercise, setId: string): void {
    if (exercise.sets.length <= 1) {
      showToast('Cannot delete the only set', 'error');
      return;
    }

    exercise.sets = exercise.sets.filter((s) => s.id !== setId);
    exercise.sets.forEach((s, idx) => {
      s.set_number = idx + 1;
    });

    if (this.session.active_set_index >= exercise.sets.length) {
      this.session.active_set_index = exercise.sets.length - 1;
    }

    saveActiveSession(this.session);
    this.render();
  }

  /* ==================== FINISH WORKOUT MODAL ==================== */

  private showFinishModal(): void {
    const existing = document.getElementById('finish-modal-overlay');
    if (existing) existing.remove();

    // 1. Calculate statistics
    let totalVolumeKg = 0;
    let totalReps = 0;
    let completedSetsCount = 0;

    for (const ex of this.session.exercises) {
      for (const s of ex.sets) {
        if (s.is_completed) {
          completedSetsCount++;
          const reps = s.actual_reps || s.target_reps || 0;
          const weight = s.actual_weight || s.target_weight || 0;
          totalReps += reps;
          // Exclude warmup from volume
          if (s.type !== 'warmup') {
            totalVolumeKg += weight * reps;
          }
        }
      }
    }

    const durationMin = Math.max(1, Math.round((Date.now() - this.session.started_at) / 60000));

    const overlay = document.createElement('div');
    overlay.id = 'finish-modal-overlay';
    overlay.className = 'modal-overlay';

    overlay.innerHTML = `
      <div class="modal-dialog">
        <h2 style="font-size: 1.4rem; display: flex; align-items: center; gap: 8px;">
          <span>🎉</span>
          <span>Workout Complete</span>
        </h2>
        <p style="color: var(--text-secondary); margin-top: 4px; font-size: 0.95rem;">
          Great job! "${escapeHtml(this.session.title)}" is complete.
        </p>

        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-value">${totalVolumeKg.toLocaleString('en-US')}</div>
            <div class="stat-label">Volume (kg)</div>
          </div>
          <div class="stat-box">
            <div class="stat-value">${durationMin}</div>
            <div class="stat-label">Duration (min)</div>
          </div>
          <div class="stat-box">
            <div class="stat-value">${completedSetsCount}</div>
            <div class="stat-label">Sets</div>
          </div>
          <div class="stat-box">
            <div class="stat-value">${totalReps}</div>
            <div class="stat-label">Reps</div>
          </div>
        </div>

        ${
          this.session.workout_id
            ? `
          <label style="display: flex; align-items: flex-start; gap: 10px; cursor: pointer; margin: 16px 0; font-size: 0.9rem; color: var(--text-primary); user-select: none;">
            <input type="checkbox" id="chk-update-template" checked style="width: 18px; height: 18px; margin-top: 2px; accent-color: var(--accent-primary);" />
            <span>Update base workout template (weights, sets, and added exercises) for next time</span>
          </label>
        `
            : ''
        }

        <div style="display: flex; flex-direction: column; gap: 10px; margin-top: 20px;">
          <button class="btn-primary" id="btn-confirm-finish">
            ✓ Save and Finish
          </button>
          <button class="btn-secondary" id="btn-export-finish-md" style="width: 100%; justify-content: center; gap: 8px;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>
            </svg>
            <span>Export to Markdown (.md)</span>
          </button>
          <button class="btn-ghost" id="btn-cancel-finish" style="color: var(--text-secondary);">
            Continue Workout
          </button>
          <button class="btn-ghost" id="btn-discard-finish" style="color: var(--accent-danger-text, var(--accent-danger)); font-size: 0.9rem; margin-top: 4px;">
            ✕ Discard & Delete Workout
          </button>
        </div>
      </div>
    `;

    document.body.appendChild(overlay);

    const exportBtn = overlay.querySelector('#btn-export-finish-md');
    exportBtn?.addEventListener('click', async () => {
      const historyRecord: WorkoutHistory = {
        id: generateUUID(),
        workout_id: this.session.workout_id,
        title: this.session.title,
        started_at: this.session.started_at,
        finished_at: Date.now(),
        total_volume_kg: totalVolumeKg,
        total_reps: totalReps,
        snapshot: this.session.exercises,
      };
      await exportWorkoutHistoryToMarkdown(historyRecord);
    });

    const cancelBtn = overlay.querySelector('#btn-cancel-finish');
    cancelBtn?.addEventListener('click', () => overlay.remove());

    const discardBtn = overlay.querySelector('#btn-discard-finish');
    discardBtn?.addEventListener('click', async () => {
      if (confirm('Discard and delete this active workout session?')) {
        overlay.remove();
        await clearActiveSession();
        this.dispose();
        this.onFinishCallback();
      }
    });

    const confirmBtn = overlay.querySelector('#btn-confirm-finish') as HTMLButtonElement | null;
    const cancelBtnEl = cancelBtn as HTMLButtonElement | null;
    const discardBtnEl = discardBtn as HTMLButtonElement | null;
    const exportBtnEl = exportBtn as HTMLButtonElement | null;

    confirmBtn?.addEventListener('click', async () => {
      const updateTemplateChk = overlay.querySelector('#chk-update-template') as HTMLInputElement | null;
      const shouldUpdateTemplate = updateTemplateChk?.checked ?? false;

      confirmBtn.disabled = true;
      if (cancelBtnEl) cancelBtnEl.disabled = true;
      if (discardBtnEl) discardBtnEl.disabled = true;
      if (exportBtnEl) exportBtnEl.disabled = true;

      try {
        await this.persistAndCompleteWorkout(shouldUpdateTemplate, totalVolumeKg, totalReps);
        overlay.remove();
      } catch (err) {
        console.error('[Session] Could not complete workout:', err);
        showToast('Could not finish workout. Your session is still active; please try again.', 'error');
        confirmBtn.disabled = false;
        if (cancelBtnEl) cancelBtnEl.disabled = false;
        if (discardBtnEl) discardBtnEl.disabled = false;
        if (exportBtnEl) exportBtnEl.disabled = false;
      }
    });
  }

  private toTemplateSet(sSet: WorkoutSet, sIdx: number): WorkoutSet {
    const weight = Number.isFinite(sSet.actual_weight)
      ? sSet.actual_weight
      : sSet.target_weight;
    const reps =
      Number.isFinite(sSet.actual_reps) && sSet.actual_reps > 0
        ? sSet.actual_reps
        : sSet.target_reps;

    return {
      id: sSet.id,
      set_number: sIdx + 1,
      type: sSet.type,
      target_weight: weight,
      actual_weight: weight,
      target_reps: reps,
      actual_reps: reps,
      is_completed: false,
      custom_rest_sec: sSet.custom_rest_sec ?? null,
    };
  }

  private toTemplateExercise(sessionEx: Exercise, orderIndex: number): Exercise {
    return {
      id: sessionEx.id,
      name: sessionEx.name,
      order_index: orderIndex,
      default_rest_sec: sessionEx.default_rest_sec || 90,
      notes: sessionEx.notes ?? '',
      previous_performance: null,
      sets: sessionEx.sets.map((s, sIdx) => this.toTemplateSet(s, sIdx)),
    };
  }

  private buildUpdatedTemplate(template: Workout): Workout {
    const matchedTemplateIds = new Set<string>();
    const nextExercises: Exercise[] = [];

    // Reserve exact ID matches first so name-fallback cannot collide with renamed exercises
    for (const sessionEx of this.session.exercises) {
      const byId = template.exercises.find(
        (e) => !matchedTemplateIds.has(e.id) && e.id === sessionEx.id
      );
      if (byId) {
        matchedTemplateIds.add(byId.id);
      }
    }

    for (const sessionEx of this.session.exercises) {
      let tmplEx = template.exercises.find((e) => e.id === sessionEx.id);
      if (!tmplEx) {
        tmplEx = template.exercises.find(
          (e) =>
            !matchedTemplateIds.has(e.id) &&
            e.name.toLowerCase() === sessionEx.name.toLowerCase()
        );
        if (tmplEx) {
          matchedTemplateIds.add(tmplEx.id);
        }
      }

      const normalized = this.toTemplateExercise(sessionEx, nextExercises.length);
      if (tmplEx) {
        normalized.id = tmplEx.id;
      }
      nextExercises.push(normalized);
    }

    for (const remainingEx of template.exercises) {
      if (!matchedTemplateIds.has(remainingEx.id)) {
        nextExercises.push({
          ...remainingEx,
          order_index: nextExercises.length,
        });
      }
    }

    return {
      ...template,
      exercises: nextExercises,
    };
  }

  private async persistAndCompleteWorkout(
    updateTemplate: boolean,
    totalVolumeKg: number,
    totalReps: number
  ): Promise<void> {
    const finishedAt = Date.now();

    // 1. Prepare updated base template if requested
    let updatedTemplate: Workout | undefined;
    if (updateTemplate && this.session.workout_id) {
      const template = await getWorkoutById(this.session.workout_id);
      if (template) {
        updatedTemplate = this.buildUpdatedTemplate(template);
      }
    }

    // 2. Prepare workout_history record
    const historyRecord: WorkoutHistory = {
      id: generateUUID(),
      workout_id: this.session.workout_id,
      title: this.session.title,
      started_at: this.session.started_at,
      finished_at: finishedAt,
      total_volume_kg: totalVolumeKg,
      total_reps: totalReps,
      snapshot: JSON.parse(JSON.stringify(this.session.exercises)) as Exercise[],
    };

    // 3. Atomically persist template (if updated), history, and clear active session
    await completeWorkoutSession({
      history: historyRecord,
      updatedTemplate,
    });

    // 4. Release resources
    this.dispose();

    showToast('Workout successfully saved to history!', 'success');
    this.onFinishCallback();
  }

  public dispose(): void {
    document.removeEventListener('visibilitychange', this.handleTimerVisibility);
    window.removeEventListener('pageshow', this.handleTimerPageShow);
    if (this.elapsedInterval) {
      window.clearInterval(this.elapsedInterval);
      this.elapsedInterval = null;
    }
    if (this.timerInterval) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    if (this.undoTimer) {
      window.clearTimeout(this.undoTimer);
      this.undoTimer = null;
    }
    const undoBar = document.getElementById('session-undo-bar');
    if (undoBar) undoBar.remove();

    releaseWakeLock();
  }

  /* ==================== HELPERS ==================== */

  private formatDuration(ms: number): string {
    const totalSec = Math.floor(Math.max(0, ms) / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;

    const pad = (n: number) => n.toString().padStart(2, '0');
    if (hrs > 0) {
      return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
    }
    return `${pad(mins)}:${pad(secs)}`;
  }

  private formatRestTime(sec: number): string {
    const mins = Math.floor(sec / 60);
    const remSec = sec % 60;
    if (mins > 0) {
      return `${mins}:${remSec.toString().padStart(2, '0')}`;
    }
    return `${sec}`;
  }

  private cycleSetType(current: SetType): SetType {
    switch (current) {
      case 'normal':
        return 'warmup';
      case 'warmup':
        return 'dropset';
      case 'dropset':
        return 'failure';
      case 'failure':
        return 'normal';
    }
  }

  private getTypeLabel(type: SetType): string {
    switch (type) {
      case 'normal':
        return 'NORM';
      case 'warmup':
        return 'W';
      case 'dropset':
        return 'D';
      case 'failure':
        return 'F';
    }
  }
}

function roundToHalf(num: number): number {
  return Math.round(num * 2) / 2;
}

function escapeHtml(str: string): string {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
