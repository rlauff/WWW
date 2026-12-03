// Layout only: existing controls keep their IDs and game handlers as they move.
(() => {
  const $ = id => document.getElementById(id);
  const make = html => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };
  const app = document.querySelector(".app"), board = document.querySelector(".board-area");
  const side = document.querySelector(".side"), under = document.querySelector(".under");
  const analysis = under.lastElementChild, graph = $("wingraph-card");
  const moves = document.querySelector(".movescol > .card"), engines = document.querySelector(".engines");
  const load = side.querySelector(":scope > .card"), review = $("review-card"), puzzles = $("puz-card");
  document.body.prepend(make(`<header class="app-header">
    <a class="brand" href="#play" aria-label="Daedalus home"><svg viewBox="0 0 28 28" aria-hidden="true"><path d="M14 2 26 24H2Z M14 9 21 21H7Z M14 16V25"/></svg><span>DAEDALUS</span><span class="brand-sub">/ Focus</span></a>
    <nav aria-label="Sections"><button data-section="play">Play</button><button data-section="study">Study</button><button data-section="puzzles">Puzzles</button></nav>
    <div class="header-actions"><button id="open-load"><span aria-hidden="true">↥</span> Load game</button><span id="new-home"></span></div>
  </header>`));
  $("new-home").append($("btn-new")); $("btn-new").classList.add("primary"); $("btn-new").textContent = "+ New game";
  const sidebar = make('<aside class="focus-sidebar" aria-label="Game tools"></aside>');
  app.append(sidebar);
  const turn = make('<section class="card turn-card" data-views="play"><h1 id="play-title">Your turn</h1><p id="play-description">Move your pawn or place a wall.</p></section>');
  turn.append($("turnline"));
  analysis.id = "analysis-card"; analysis.dataset.views = "play study";
  analysis.querySelector("h2").firstChild.textContent = "Live analysis ";
  const switchRow = $("analyse").closest(".row");
  analysis.querySelector("h2").append($("analyse").closest("label"));
  $("analyse").closest("label").lastChild.textContent = "";
  $("analyse").setAttribute("aria-label", "Live analysis");
  switchRow.remove(); // Preset is reinserted into search settings below.
  const status = make(`<div class="analysis-message" role="status" aria-live="polite"><div><i id="analysis-dot"></i><strong id="analysis-label">Off</strong></div><p id="analysis-message">Enable to see candidate moves.</p><button id="analysis-retry" hidden>Retry analysis</button></div>`);
  analysis.querySelector("h2").after(status);
  const metrics = make(`<div class="analysis-results"><div class="analysis-metrics"><div><span>Best move</span><strong id="best-move">—</strong></div><div><span>Player 1 win chance</span><strong id="win-chance">—</strong></div></div><p class="analysis-legend"><span class="engine-key">● AI move</span><span class="quality-key">● Strong → weak</span></p><table class="candidates"><thead><tr><th>Move</th><th>Visits</th><th title="Deepest completed simulation in plies, including this move">Depth</th></tr></thead><tbody id="candidate-list"><tr><td colspan="3" class="muted">Enable analysis to see candidates.</td></tr></tbody></table></div>`);
  status.after(metrics);
  const candidateScroll = make('<div class="candidate-scroll"></div>');
  metrics.querySelector("table").before(candidateScroll);
  candidateScroll.append(metrics.querySelector("table"));
  let candidatesHeld = false;
  $("candidate-list").addEventListener("pointerdown", () => { candidatesHeld = true; });
  for (const event of ["pointerup", "pointercancel"]) document.addEventListener(event, () => {
    if (!candidatesHeld) return;
    candidatesHeld = false;
    // Let the click finish before a new ranking moves the pressed button.
    setTimeout(() => window.focusRender(), 0);
  });
  metrics.append(make('<p class="candidate-help">Click a move to play it. Board numbers show visits.</p>'));
  const advanced = make('<details class="more search-details"><summary>Analysis settings</summary><div></div></details>');
  const advBody = advanced.querySelector("div");
  // Keep network, preset and advanced settings available without crowding the board.
  const presetRow = make('<div class="row"><label for="presetA">Preset</label></div>');
  presetRow.append(switchRow.querySelector("select")); advBody.append(presetRow);
  const brainRow = $("brainA").closest(".row"); advBody.append(brainRow);
  const search = $("thrA").closest("details"); advBody.append(search);
  const fullCard = make('<section class="full-game-tools" id="full-analysis-card" aria-label="Full game analysis"></section>');
  const fullRow = $("btn-full").closest(".row");
  fullRow.classList.add("full-actions");
  const budget = make('<div class="row full-budget"></div>');
  const budgetLabel = fullRow.querySelector("label");
  budgetLabel.textContent = "Simulations per position"; budgetLabel.classList.add("sr-only");
  budget.append(budgetLabel, $("fullSims"), make('<span class="unit">sims / pos</span>'));
  $("btn-full").textContent = "Analyze game";
  fullRow.append(budget);
  const gameSummary = make('<details class="more game-summary"><summary>Game summary</summary></details>');
  gameSummary.append($("full-summary"));
  fullCard.append(fullRow, $("full-prog"), $("full-state"));
  analysis.querySelector("h2").after(fullCard);
  const fullNote = analysis.querySelector(":scope > .note"); if (fullNote) fullNote.remove();
  analysis.append(advanced);
  const layers = $("heads").closest("details");
  layers.classList.add("overlay-details"); layers.querySelector("summary").textContent = "Overlay layers";
  layers.querySelector("div").prepend($("overlay").closest(".row"));
  analysis.insertBefore(layers, advanced);
  const playerSettings = make('<details class="card player-settings" open data-views="play study"><summary>Players & engine</summary></details>');
  sidebar.append(playerSettings);
  playerSettings.append(engines);
  engines.querySelector(":scope > .note").hidden = true;
  // Long weight paths are optional details; the chosen backend remains visible.
  for (const slot of [1, 2]) {
    const details = $("thr" + slot).closest("details");
    details.querySelector("summary").textContent = "Search settings";
    const weight = $("wts" + slot);
    const weightRow = make('<div class="row"><label>Weights</label></div>');
    weightRow.append(weight);
    details.querySelector("div").prepend($("time" + slot).closest(".row"), weightRow);
    $("wts" + slot).placeholder = "Default network";
    $("wts" + slot).setAttribute("aria-label", "Player " + slot + " weights");
  }
  $("wtsA").placeholder = "Default network"; $("wtsA").setAttribute("aria-label", "Analysis weights");
  moves.id = "history-card"; moves.dataset.views = "play study";
  moves.querySelector("h2").firstChild.textContent = "Move history ";
  moves.append($("btn-copy")); $("btn-copy").classList.add("copy-moves");
  review.dataset.views = "study";
  puzzles.dataset.views = "puzzles";
  puzzles.querySelector("h2").firstChild.textContent = "Puzzles ";
  $("puz-filter").options[0].textContent = "All difficulties";
  for (const o of Array.from($("puz-filter").options).slice(1)) o.textContent = o.value[0].toUpperCase() + o.value.slice(1);
  $("puz-empty").firstChild.textContent = "No puzzles are available yet. ";
  $("puz-empty").querySelector("b")?.remove();
  // Remove the source-code explanation, while preserving the retry action.
  const retryLoad = $("btn-puz-retry-load"); $("puz-empty").textContent = "No puzzles are available yet. "; $("puz-empty").append(retryLoad);
  $("btn-puz-next").textContent = "Next puzzle →"; $("btn-puz-next").classList.add("primary");
  $("btn-puz-playout").classList.remove("primary"); $("btn-puz-exit").textContent = "← Browse puzzles";
  $("puz-live").prepend(make('<h1 class="puzzle-question">Find the winning move</h1>'));
  $("puz-verdict").before(make('<div class="puzzle-wait">● Waiting for your move</div>'));
  const provenance = make('<details class="more"><summary>Puzzle details</summary></details>');
  provenance.append($("puz-live").querySelector(".stats"), $("puz-provenance")); $("puz-live").append(provenance);
  // A single tool surface: only the selected workspace occupies the sidebar.
  turn.hidden = true; board.append(turn);
  const toolTabs = make('<nav class="tool-tabs" role="tablist" aria-label="Game tools" data-views="play study"><button type="button" id="tool-analysis" role="tab" aria-controls="pane-analysis" data-tool="analysis">Analysis</button><button type="button" id="tool-moves" role="tab" aria-controls="pane-moves" data-tool="moves">Moves</button><button type="button" id="tool-setup" role="tab" aria-controls="pane-setup" data-tool="setup">Setup</button></nav>');
  const workspace = make('<div class="tool-workspace" data-views="play study"></div>');
  const panes = {};
  for (const name of ["analysis", "moves", "setup"]) {
    const pane = make('<section class="tool-pane" id="pane-' + name + '" role="tabpanel" aria-labelledby="tool-' + name + '"></section>');
    panes[name] = pane; workspace.append(pane);
  }
  panes.analysis.append(analysis);
  panes.moves.append(moves, gameSummary, review);
  panes.setup.append(playerSettings, advanced);
  sidebar.append(toolTabs, workspace, puzzles);
  let activeTool = "analysis";
  const selectTool = name => {
    activeTool = name;
    for (const button of toolTabs.querySelectorAll("button")) {
      const active = button.dataset.tool === name;
      button.setAttribute("aria-selected", String(active)); button.tabIndex = active ? 0 : -1;
      panes[button.dataset.tool].hidden = !active;
    }
  };
  for (const button of toolTabs.querySelectorAll("button")) button.onclick = () => selectTool(button.dataset.tool);
  toolTabs.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    const names = ["analysis", "moves", "setup"];
    const index = event.key === "Home" ? 0 : event.key === "End" ? 2
      : (names.indexOf(activeTool) + (event.key === "ArrowRight" ? 1 : 2)) % 3;
    selectTool(names[index]); $("tool-" + names[index]).focus();
  };
  selectTool("analysis");
  const sharedStatus = $("status"); sharedStatus.setAttribute("role", "status"); sharedStatus.setAttribute("aria-live", "polite");
  sidebar.prepend(sharedStatus);
  const player = (id, side) => make(`<div class="board-player p${side}" id="${id}"><i></i><strong>Player ${side}</strong><span class="player-control"></span><span class="player-walls walls"></span></div>`);
  board.prepend(player("board-player2", 2));
  const boardRow = document.querySelector(".board-row");
  const frame = make('<div class="board-frame"></div>');
  $("board").before(frame); frame.append($("board"));
  $("board").setAttribute("role", "img"); $("board").setAttribute("aria-label", "Quoridor board. Select a highlighted square to move, or a gap to place a wall.");
  for (const edge of ["top", "bottom", "left", "right"]) {
    frame.append(make(`<div class="board-axis ${edge}" aria-hidden="true"></div>`));
  }
  // Turning the board around turns the files and ranks with it, so the axis
  // labels are painted from the flip state rather than written once. The board
  // itself is rotated in CSS: every cell, wall and pawn already carries its own
  // click handler, so the browser hit-tests the rotated elements and no
  // coordinate maths has to know about any of this.
  const paintAxes = flipped => {
    for (const edge of ["top", "bottom", "left", "right"]) {
      const labels = ["top", "bottom"].includes(edge) ? "abcdefghi".split("") : [9,8,7,6,5,4,3,2,1];
      if (flipped) labels.reverse();
      frame.querySelector(".board-axis." + edge)
        .replaceChildren(...labels.map(label => make(`<span>${label}</span>`)));
    }
  };
  boardRow.after(player("board-player1", 1));
  const controls = document.querySelector(".controls"), nav = document.querySelector(".moves-nav");
  controls.prepend(nav); nav.classList.add("board-nav");
  nav.dataset.views = "study"; controls.querySelector(".buttons").dataset.views = "play";
  // Flip lives in .controls, which carries no data-views, so it is present in
  // Play, Study and Puzzles alike. The choice is per-browser and sticky: when
  // you analyse from one side you usually want to stay there.
  const flip = make('<button type="button" class="board-flip" id="flip-board" aria-pressed="false" title="Flip the board">\u21c5 Flip</button>');
  const applyFlip = on => {
    if (on) document.body.dataset.flip = "1"; else delete document.body.dataset.flip;
    flip.setAttribute("aria-pressed", on ? "true" : "false");
    paintAxes(on);
    try { localStorage.setItem("daedalus.flip", on ? "1" : "0"); } catch (e) {}
  };
  flip.onclick = () => applyFlip(document.body.dataset.flip !== "1");
  controls.append(flip);
  let flipped = false;
  try { flipped = localStorage.getItem("daedalus.flip") === "1"; } catch (e) {}
  applyFlip(flipped);
  const aiMove = $("btn-play"); aiMove.textContent = "AI move";
  $("btn-auto").classList.add("primary");
  board.append(graph); graph.dataset.views = "study";
  // A modal keeps importing a game accessible from every section.
  const dialog = make('<dialog id="load-dialog"><div class="dialog-title"><h2>Load a game</h2><button id="close-load" aria-label="Close load game">×</button></div></dialog>');
  const loadSource = $("load-src"); loadSource.hidden = true; load.append(loadSource);
  load.querySelector("h2").remove(); dialog.append(load); document.body.append(dialog);
  $("open-load").onclick = () => dialog.showModal(); $("close-load").onclick = () => dialog.close();
  dialog.addEventListener("click", event => { if (event.target === dialog) dialog.close(); });
  const originalNew = $("btn-new").onclick;
  $("btn-new").onclick = async () => {
    if (busy) { say("Wait for the current operation to finish."); return; }
    if (puz.live) puzzleExit();
    window.focusView("play");
    await originalNew();
  };
  const originalLoad = $("btn-load").onclick;
  $("btn-load").onclick = async () => { await originalLoad(); if (!$("status").classList.contains("bad")) { dialog.close(); if (puz.live) puzzleExit(); window.focusView("study"); } };
  $("load-input").onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); $("btn-load").click(); } };
  app.replaceChildren(board, sidebar);
  const initialView = ["play", "study", "puzzles"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "play";
  const playerKinds = { play: [kind(1), kind(2)], study: ["human", "human"] };
  let view = null;
  window.focusView = next => {
    if (next !== view) {
      if (playerKinds[view]) playerKinds[view] = [kind(1), kind(2)];
      if (playerKinds[next]) for (const side of [1, 2]) $("kind" + side).value = playerKinds[next][side - 1];
      if (next === "study") { auto = false; $("btn-auto").textContent = "Auto-play"; }
    }
    view = next;
    document.body.dataset.view = view;
    history.replaceState(null, "", "#" + view);
    for (const tab of document.querySelectorAll("[data-section]")) {
      const active = tab.dataset.section === view; tab.setAttribute("aria-current", active ? "page" : "false");
    }
    for (const section of document.querySelectorAll("[data-views]")) section.classList.toggle("view-hidden", !section.dataset.views.split(" ").includes(view));
    if (view === "puzzles" && puz.live && !puz.answered && $("analyse").checked) { $("analyse").checked = false; setAnalysis(false); }
    redraw();
  };
  for (const button of document.querySelectorAll("[data-section]")) button.onclick = () => window.focusView(button.dataset.section);
  $("analysis-retry").onclick = () => { if (/[Rr]eload/.test(analysisState.message)) { location.reload(); return; } $("analyse").checked = true; setAnalysis(true); };
  window.focusRender = () => {
    for (const side of [1,2]) {
      const strip = $("board-player" + side);
      strip.querySelector(".player-control").textContent = (kind(side) === "human" ? "You" : "Daedalus")
        + (state && state.to_move === side && !over() ? " · to move" : "");
      paintWalls(strip.querySelector(".walls"), state ? state.walls[side - 1] : 10);
      strip.classList.toggle("active", !!state && state.to_move === side && !over());
    }
    $("play-title").textContent = !state ? "Starting engine…" : over() ? (state.outcome ? "Player " + state.outcome + " wins" : "Draw") : busy ? "Working…" : kind(state.to_move) === "human" ? "Your turn" : "Daedalus to move";
    $("play-description").textContent = over() ? "Start a new game or review this one in Study." : "Move your pawn or place a wall.";
    const phase = analysisState.phase;
    analysis.dataset.phase = phase;
    const titles = { off:"Off", loading:"Preparing analysis", ready:"Network ready", waiting:"Waiting", running:"Analyzing", error:"Analysis unavailable", idle:"Analysis paused" };
    $("analysis-label").textContent = titles[phase] || phase;
    $("analysis-message").textContent = analysisState.message;
    if (phase === "running" && WASM() && /NO WEBGPU/.test(netBackendNote())) $("analysis-message").textContent += " · CPU fallback (slower)";
    if (phase === "running" && !$("overlay").checked) $("analysis-message").textContent = "Analysis is running · board overlay is hidden.";
    $("analysis-retry").textContent = /[Rr]eload/.test(analysisState.message) ? "Reload page" : "Retry analysis";
    $("analysis-retry").hidden = phase !== "error";
    document.body.classList.toggle("show-eval", view === "study" || (view === "play" && $("analyse").checked));
    analysis.classList.toggle("compact", view === "play" && !$("analyse").checked);
    const shot = analysisForBoard();
    const saved = shot && !freshSnap();
    if (saved && ["off", "idle", "waiting"].includes(phase)) {
      $("analysis-label").textContent = "Saved analysis";
      $("analysis-message").textContent = "Full analysis · " + full.ms + " simulations per position";
    }
    const reading = evalForBoard();
    $("best-move").textContent = shot ? nameOf(shot.moves[0].label, state) : "—";
    $("win-chance").textContent = reading ? Math.round(50 + 50 * reading.value) + "%" : "—";
    if (!candidatesHeld) {
      const body = $("candidate-list");
      const candidates = shot ? shot.moves.slice(0, 5) : [];
      // Preserve candidate buttons during live updates for the same reason as
      // board targets. Only values change while a pointer is held down.
      const ids = candidates.map(move => move.i).join(",");
      const position = positionKey(state);
      if (body.dataset.position !== position) {
        body.replaceChildren(); body.dataset.position = position; body.dataset.ids = "";
      }
      if (!candidates.length) {
        if (body.dataset.ids !== "empty") {
          body.replaceChildren(make('<tr><td colspan="3" class="muted"></td></tr>'));
          body.dataset.ids = "empty";
        }
        body.querySelector("td").textContent = $("analyse").checked ? "Waiting for candidate moves…" : "Enable analysis to see candidates.";
      } else {
        const existing = new Map([...body.querySelectorAll("tr[data-move]")].map(row => [+row.dataset.move, row]));
        if (body.dataset.ids === "empty") body.replaceChildren();
        for (const move of candidates) {
          let row = existing.get(move.i);
          if (!row) {
            row = make('<tr><td><button type="button" class="candidate-move"></button></td><td></td><td></td></tr>');
            row.dataset.move = move.i;
            row.querySelector("button").onclick = () => {
              if (!busy && position === positionKey(state) && kind(state.to_move) === "human" && !over()) play(move.i);
            };
          }
          const button = row.querySelector("button");
          button.textContent = nameOf(move.label, state);
          button.style.color = candidateColour(move, shot.moves[0]);
          button.disabled = busy || kind(state.to_move) !== "human" || over();
          button.title = move.i === shot.moves[0].i ? "The move the engine would play" : "Play this alternative";
          row.children[1].textContent = move.visits.toLocaleString();
          row.children[2].textContent = Number.isFinite(move.depth) ? move.depth + " ply" : "—";
          row.classList.toggle("engine-choice", move.i === shot.moves[0].i);
          // Do not reinsert rows on every snapshot: even a DOM move can interrupt a click.
          if (body.dataset.ids !== ids) body.append(row);
          existing.delete(move.i);
        }
        for (const row of existing.values()) row.remove();
        body.dataset.ids = ids;
      }
    }
    document.body.classList.toggle("has-graph", view === "study" && graph.style.display !== "none");
    $("puz-card").classList.toggle("solving", !!puz.live);
    const puzzleHeading = puzzles.querySelector("h2");
    puzzleHeading.firstChild.textContent = puz.live ? "Puzzle " + (puz.at + 1) + " " : "Puzzles ";
    $("puz-src").textContent = puz.live ? (puz.live.difficulty || "Unrated") : puz.all.length + " positions";
    $("btn-puz-retry").disabled = busy;
    $("btn-puz-next").disabled = busy || puz.at + 1 >= puz.all.length;
    $("btn-puz-show").disabled = busy;
    // Labels for the inherited settings controls, including compact selects.
    for (const field of document.querySelectorAll("input,select")) if (!field.getAttribute("aria-label") && !field.labels?.length) field.setAttribute("aria-label", field.id.replace(/([A-Z0-9])/g," $1"));
  };
  window.focusView(initialView);
})();
