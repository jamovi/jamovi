InteractionManager and FocusLoop reference
=================================

Purpose
-------

FocusLoop coordinates keyboard focus ownership for structured UI regions such
as menus, panels, modals, variable editors, and nested controls. It is not just
a tab trap. It tracks which registered region owns the current focus context,
which modal currently traps focus, how focus should move into and out of a
region, which KeyTip path is active, and which keyboard shortcuts are
available.

The public module is:

  client/common/interactionmanager.ts

The top-level singleton exported from that module is an InteractionManager. It owns focus
loop registration, focus mode, KeyTips, shortcuts, keyboard navigation, and
window bridging.

The files in:

  client/common/interactionmanager/

are internal support modules, tests, and reference docs. The main internal
pieces are:

  - focusloop.ts: FocusLoop, the handle returned by
    registerLoop()
  - loopregistry.ts: FocusLoopRegistry, loop registration and static options
  - lifecycle.ts: focusin-driven activation, active loop ownership, modal state,
    and deactivation behavior
  - keyboardnavigation.ts: Tab, arrow, Enter, and exit-key handling
  - keytipcontroller.ts: visible KeyTip labels, KeyTip paths, and KeyTip actions
  - shortcuts.ts: executable keyboard shortcut registration and dispatch

Shared styles live in this directory:

  - focusloop.css: loop-root focus behavior
  - focusoutline.css: shared suppression of focus outlines in default/hover
    mode, imported by the main window and results frame. Components define
    their focus appearance; graphic selection borders remain independent.
  - keytips.css: visible KeyTip label styling


Core model
----------

The core invariant is:

  Focus entering a registered loop activates that loop as the active focus
  context, unless the loop is a passive keyToEnter root.

FocusLoop relies on focusin as the commit point. The public activation API
should be understood as an activation request:

  loop.activate(options)

activate() stores dynamic activation options and moves focus toward the loop.
The resulting focusin event activates the loop. If focus is already inside the
loop, the loop is activated without moving focus, except for keyToEnter root
focus where explicit activation should move to the loop's initial focus target.

An activation request that cannot place focus, because the loop has nothing
focusable in it or has not been rendered yet, does not activate the loop. The
loop returns to registered and activates later, when focus does reach it.

Key concepts:

Registered
  The element has been registered as a loop but does not currently own focus.

Activating
  An explicit activation request is in progress. Activation options are
  temporarily held until focusin activates the loop.

Active
  The loop owns focus context. For normal loops, focus should be inside the loop
  or inside a contained active child loop. For modals, outside focus is trapped.
  If an active loop's root element receives focus, FocusLoop restores focus to
  the previous focused descendant when possible. FocusLoop first uses the
  focusin relatedTarget when it is a valid descendant, then falls back to the
  last focused descendant it has seen. The root acts as a focus controller, not
  as active content.

Modal
  A modal loop traps passive focus outside itself. Explicit pending activation
  of another modal is allowed so modal-to-modal transitions can activate
  through focusin.

keyToEnter
  The loop root is an activation point, not the loop's active content. Passive
  focus on the root does not activate the loop. Pressing Enter or calling
  loop.activate() activates the loop.

Exit selector
  A selector or element used for programmatic focus passing when a loop
  deactivates. Focus is not passed for mouse or focus-transfer deactivation.


Public API
----------

Register a loop:

  const loop = interactionManager.registerLoop(element, { level: 1 });

registerLoop() declares the focus loop. It does not move focus or activate the
loop. It returns a FocusLoop handle, which can be used for lifecycle
events and per-loop properties:

  loop.on('activate', () => {
      // optional component work
  });

  loop.on('deactivate', event => {
      event.cancel = true;
  });

Retrieve an existing registered loop:

  const loop = interactionManager.getFocusLoop(element);

Activate by normal focus:

  element.focus();

or:

  childControl.focus();

Use explicit activation when FocusLoop should choose the initial focused control, the
loop root is not the natural focus target, keyToEnter should be activated, a modal
transition is intentional, or dynamic activation options are needed:

  loop.activate({
      withMouse: false,
      exitSelector: button,
      closeFocusMode: 'keyboard',
  });

Deactivate explicitly:

  loop.deactivate({ source: 'programmatic' });

Unregister permanently:

  loop.unregister();

unregister() removes loop classes, registered listeners, and active lifecycle
references for that loop. The old FocusLoop handle is then removed;
calling activate(), deactivate(), or unregister() on it throws.

Listen for focus mode changes:

  interactionManager.on('modeChanged', transition => {
      if (transition.mode === 'keyboard') {
          // optional component work
      }
  });

modeChanged receives a FocusModeTransition containing previousMode, mode,
options, and fromBroadcast.

KeyTips and executable shortcuts are exposed as focused public controllers:

  import interactionManager, { keyTips, shortcuts } from '../common/interactionmanager';

  keyTips.register(button, { key: 'S' });
  keyTips.update();

  shortcuts.register('Ctrl+KeyS', () => save(), 'Save project');
  shortcuts.setDirection('ltr');

The named keyTips and shortcuts exports are the same controller instances owned
by the default InteractionManager singleton.


Choosing element.focus() or loop.activate()
-------------------------------------------

Prefer element.focus() when:

  - the element or child control is naturally focusable
  - no dynamic activation options are needed
  - keyToEnter is false or not set

Use loop.activate() when:

  - initial focus should be chosen by the loop
  - the loop element is not itself the control receiving focus
  - direction matters
  - exitSelector is dynamic
  - closeFocusMode is dynamic
  - the loop root has keyToEnter and should now be activated
  - a modal transition is intentional


Activation Examples
--------------

Focusable loop root:

  const panel = document.createElement('div');
  panel.tabIndex = -1;

  interactionManager.registerLoop(panel, { level: 1 });

  // This is enough. The focusin event activates the loop.
  panel.focus();

Focusable child inside a loop:

  const panel = document.createElement('div');
  const input = document.createElement('input');
  panel.append(input);

  interactionManager.registerLoop(panel, { level: 1 });

  // This also activates the loop, because focus lands inside panel.
  input.focus();

Loop root is not the natural focus target:

  const panel = document.createElement('div');
  const firstButton = document.createElement('button');
  panel.append(firstButton);

  interactionManager.registerLoop(panel, { level: 1 });

  // Ask FocusLoop to activate the loop and move focus to its initial focus target.
  interactionManager.getFocusLoop(panel).activate();

Focused child behavior:

When focus lands on a child inside a registered loop, the focusin event activates
that loop:

  input.focus();

Calling loop.activate() while focus is already inside the loop is allowed, but
it is normally only useful when refreshing dynamic activation options. It does
not move focus away from the current child.

If the active loop root later receives focus, such as from clicking a focusable
container, FocusLoop restores focus to the previous focused child when it can:

  input.focus();

  // Later, if panel itself receives focus, focus returns to input.
  panel.focus();


Options
-------

JavaScript options:

  interactionManager.registerLoop(menu, {
      level: 1,
      modal: true,
      keyToEnter: true,
      hoverFocus: true,
      allowKeyPaths: true,
      needsDeactivate: true,
      inertWhenInactive: true,
      closeOnPointerOutside: true,
      exitKeys: ['Escape'],
      exitSelector: button,
      closeFocusMode: 'keyboard',
  });

Dynamic activation options:

  loop.activate({
      withMouse: false,
      direction: 'down',
      exitSelector: button,
      closeFocusMode: 'keyboard',
  });

Static options can also be placed on the element. JavaScript options passed to
registerLoop() override attributes.

  <div fl-level="1"
       fl-modal
       fl-keyToEnter
       fl-allowKeyPaths
       fl-exitKeys="Escape Alt+ArrowUp"
       fl-exitSelector=".jmv-ribbon-tab"
       fl-closeFocusMode="default">
  </div>

Supported attributes:

  fl-level             -> level
  fl-modal             -> modal
  fl-keyToEnter        -> keyToEnter
  fl-hoverFocus        -> hoverFocus
  fl-allowKeyPaths     -> allowKeyPaths
  fl-needsDeactivate   -> needsDeactivate
  fl-inertWhenInactive -> inertWhenInactive
  fl-closeOnPointerOutside -> closeOnPointerOutside
  fl-exitSelector      -> exitSelector
  fl-closeFocusMode    -> closeFocusMode
  fl-exitKeys          -> exitKeys

Boolean attributes are true when present. The values "false", "0", "no", and
"off" are treated as false.

registerLoop() writes the resolved level to fl-level and adds the menu-level
class onto the registered element.

The TypeScript options type for registerLoop() is IFocusLoopOptions.


Common patterns
---------------

Simple loop:

  const loop = interactionManager.registerLoop(this.el, { level: 1 });

  // Passive focus activation is enough:
  this.el.focus();

  // Or explicitly request activation:
  loop.activate();

Use for a panel or list where focus inside the region should activate keyboard
navigation for that region.

keyToEnter loop:

  const loop = interactionManager.registerLoop(list, {
      level: 2,
      keyToEnter: true,
  });

Passive root focus:

  list.focus();

does not activate list. Pressing Enter while list has focus, or calling:

  loop.activate();

activates the loop and moves focus to the initial focus target.

Modal loop:

  const loop = interactionManager.registerLoop(dialog, {
      level: 2,
      modal: true,
      exitKeys: ['Escape'],
  });

  loop.activate();

While active, passive focus outside dialog is redirected back into dialog.
Registering a modal also sets aria-modal="true" and ensures the root can
receive focus with tabindex="-1" when needed. Non-keyToEnter modal root focus
is redirected to the first focusable item inside the modal.

keyToEnter modal:

  const loop = interactionManager.registerLoop(editor, {
      level: 2,
      modal: true,
      keyToEnter: true,
      exitSelector: editor,
      exitKeys: ['Escape'],
  });

Passive focus on editor does not activate it. Explicit activation moves to the
first focusable item and commits modal mode.

Modal-to-modal transition:

  loopA.activate();
  loopB.activate();

Explicitly activating a second modal while another modal is active is allowed.
The pending activation lets the second modal activate through focusin instead of being
blocked by the first modal's focus trap. The first modal is suspended, and the
second modal becomes active. Deactivating the second modal restores the suspended
modal when it is still connected. A disconnected suspended modal is cleared
instead of being restored.

Contained child loop inside modal:

  const modalLoop = interactionManager.registerLoop(modal, { modal: true });
  interactionManager.registerLoop(child, { level: 2 });

  modalLoop.activate();
  childControl.focus();

The child loop becomes active, and the modal still traps outside focus. If the
modal root receives focus while a contained child loop is active, FocusLoop
restores focus into the child loop instead of collapsing focus ownership back
to the modal root.

Nested non-modal loops:

When focus moves from a parent loop into a contained child loop, the parent can
remain active while the child becomes the focused loop. When focus moves from a
child loop back to its parent or to a sibling, the child loop deactivates.


Deactivation and closing
------------------------

Programmatic deactivation:

  loop.deactivate({ source: 'programmatic' });

Mouse deactivation:

  loop.deactivate({ source: 'mouse' });

Focus-transfer deactivation:

  loop.deactivate({ source: 'focus-transfer' });

Only programmatic deactivation can pass focus through exitSelector. Mouse and
focus-transfer deactivations do not pass focus to the exit selector.

After a mouse deactivation focus goes where the click puts it. If the click
landed on something that can't take focus, leaving focus inside the closed
loop or nowhere, it goes back to the loop this one is nested in (see below) if
that's still open, or else to the default focus control. This is checked once
the click's own focus change is done.

Nesting
-------

A loop is nested in the loop its exit target is in: the loop it was opened
from, wherever it is on the page. A panel opened from a toolbar button (its
exitSelector) is nested in the toolbar's loop; a context menu opened with focus
in the panel (focus returns there when it closes) is nested in the panel's.
The outermost loop and every loop nested in it, open, are a group.

closeOnPointerOutside makes a loop open for as long as its group has focus and
clicks: for a region that stays shown while it's in use, and closes when it's
left (an overlay panel). The loop

- stays open underneath while focus moves elsewhere in its group (to the
  toolbar it was opened from, or a menu opened from it), as a modal does under
  another modal;
- closes, as the mouse, on a pointerdown outside its group, even while open
  underneath. The pointerdown is seen on capture, so a control that stops it
  still closes the loop. A pointerdown inside the group is left to its
  controls: a click on the toolbar button that opened the panel toggles it;
- closes, as a focus transfer, when focus lands outside its group.

  const toolbar = interactionManager.registerLoop(toolbarElement, {
      closeOnPointerOutside: true,
  });
  const loop = interactionManager.registerLoop(panel, {
      exitKeys: ['Escape'],
      exitSelector: button,  // in the toolbar: the panel is nested in it
      closeOnPointerOutside: true,
  });

  // the panel is shown while its loop is open
  loop.on('deactivate', () => closePanel());

Hiding the region doesn't close its loop by itself: if focus has already moved
elsewhere in the group (the toolbar), deactivate it when it's hidden.

When a loop's focused control is removed while the loop is open (it
re-rendered), focus goes back into the loop.

deactivate can cancel programmatic and focus-transfer deactivation:

  const loop = interactionManager.registerLoop(panel);

  loop.on('deactivate', event => {
      event.cancel = true;
  });

Mouse deactivation cannot be cancelled.

Use exitSelector when closing a loop should return focus to a known control:

  const loop = interactionManager.registerLoop(menu, {
      exitSelector: button,
      exitKeys: ['Escape'],
  });

  loop.deactivate({ source: 'programmatic' });

Use deactivate when deactivating a loop should close or hide UI:

  const loop = interactionManager.registerLoop(panel, {
      exitKeys: ['Escape'],
  });

  loop.on('deactivate', () => {
      panel.removeAttribute('open');
  });

New close behavior should be implemented with deactivate/activate listeners,
not registration options.

Focus moving naturally to another registered normal loop usually does not need
an explicit deactivate call. focusin reconciliation handles that.

Use loop.deactivate() when a component is explicitly closing, cancelling,
hiding, or passing focus somewhere specific.

Close a menu from a button or command:

  closeButton.addEventListener('click', () => {
      loop.deactivate({ source: 'programmatic' });
  });

Close on Escape:

  interactionManager.registerLoop(menu, {
      exitKeys: ['Escape'],
      exitSelector: openerButton,
  });

Keyboard navigation calls loop deactivation when Escape is pressed. Component code
does not need to add a separate Escape handler unless it has extra behavior.

Close a modal:

  const loop = interactionManager.registerLoop(dialog, {
      modal: true,
      exitKeys: ['Escape'],
  });

  loop.on('deactivate', () => {
      dialog.close();
  });

  loop.deactivate({ source: 'programmatic' });

Passive focus outside a modal is trapped, so modal close should normally be an
explicit deactivation request.

Hide from the deactivate handler, not alongside it:

  loop.on('deactivate', () => { panel.classList.remove('visible'); });

  hide() {
      loop.deactivate({ source: 'programmatic' });
  }

Programmatic deactivation can be refused, by a deactivate handler or because the
loop is not active. Hiding separately from the deactivation means the UI can
disappear while the loop stays active, and a hidden modal still traps focus.
Making the hide a consequence of the deactivation keeps the two in step.

inertWhenInactive:

  const loop = interactionManager.registerLoop(dialog, {
      modal: true,
      inertWhenInactive: true,
  });

The loop root carries the inert attribute whenever the loop is not active or
activating, so a closed dialog cannot receive focus at all. Without this, a
modal that is only hidden with CSS stays focusable, and focus landing inside it
re-activates the loop and re-arms its focus trap. Browsers differ on whether a
clipped or transitioning subtree can be focused, so this also removes a class of
browser-specific focus bugs. inert also removes the subtree from the
accessibility tree, so no separate aria-hidden is needed.

Registering the loop applies inert immediately, because registration happens
before activation and the loop is therefore not yet active. Only opt in for a
loop that starts closed.

inert is applied when a loop closes and released when a loop is asked to open.
It is not tied to loop state, because two different things both leave a loop
registered: a loop that has closed, and an activation request that could not
place focus. A loop is commonly activated in the same task that shows it,
before the browser has rendered it as visible, and nothing in it can take focus
until then. Such a request leaves the loop released, so it activates normally
once its contents appear and take focus.

inertWhenInactive suits a narrow shape of modal, and most do not have it. A
modal qualifies only when all of the following hold:

  - it is not keyToEnter. A keyToEnter root is deliberately focusable while
    inactive, which is the opposite of what this option asserts.
  - its exitSelector is outside the loop, or it has none.
  - it is activated explicitly, not by focus landing in it.
  - it is activated in the same step that shows it. inert blocks pointer
    events as well as focus, so a modal that is visible before it is activated
    would not respond to clicks in between.

Loops that do not qualify are covered by the active modal focus check described
under Implementation notes, which applies to every modal.

An inertWhenInactive loop cannot be activated by focus, because it is not
focusable while inactive. Activate it explicitly with loop.activate(). Do not
use it for a loop that should stay interactive while another loop is active.

Registration hands the inert attribute to FocusLoop for the lifetime of the
registration. unregister() restores whatever the attribute was before, so a
component that manages its own inert does not lose it.

Do not combine inertWhenInactive with an exitSelector that points inside the
loop. The loop becomes inert before focus is passed on deactivation, so an exit
target inside it can no longer be focused.

Hide or remove UI before focus naturally moves:

  if (panelIsOpen) {
      loop.deactivate({ source: 'programmatic' });
      panel.hidden = true;
  }

FocusLoop normally reconciles active loop state from focusin events. If an
active loop is hidden or removed before focus moves to another element,
FocusLoop may not receive a useful focusin event and may still treat the closed
loop as active. Calling deactivate() first explicitly deactivates the loop
before the DOM changes.

Removal is backstopped. If a loop's element leaves the document while the loop
is still referenced as the focused loop, the active modal, or a suspended
modal, FocusLoop releases those references, returns the loop to registered, and
promotes the next suspended modal. Each release is reported with a
"Released dead focus loop reference" console warning.

This backstop is not a substitute for deactivate(). It does not run deactivate
handlers, so component close behavior is skipped.

An active modal is checked again before it traps focus. If its root has become
unable to hold focus, because it is inert, not rendered, or visibility hidden,
the modal is released instead of trapping. Without that check, a modal hidden
with CSS keeps swallowing every focusin with no way back. The check is on the
modal root only, so a visible modal whose contents have not rendered yet keeps
its trap.

This check is the general protection, and applies to every modal.
inertWhenInactive is the stronger one, because it stops focus reaching a closed
modal at all rather than recovering afterwards, but it only suits the shape of
modal described under Options.

Mouse dismissal:

  menu.addEventListener('mouseleave', () => {
      loop.deactivate({ source: 'mouse' });
  });

Mouse deactivation cannot be cancelled and does not pass focus to exitSelector.


Keyboard navigation
-------------------

Keyboard navigation is active outside default focus mode. When focus is in a
loop:

  - Tab and Shift+Tab wrap through tabbable controls in the current loop.
    SVG elements with tabindex participate too; their rendered bounding box
    supplies the size check because SVG has no offsetWidth/offsetHeight.
  - Arrow keys move through keyboard-focusable controls by geometry.
  - [vloop="true"] scopes vertical arrow navigation.
  - [hloop="true"] scopes horizontal arrow navigation.
  - If focus is on the loop root, arrow navigation explicitly activates the loop
    and chooses the first or last focusable item based on direction.
  - Elements can block directional arrow movement with classes such as
    block-focus-up, block-focus-down, block-focus-left, and block-focus-right.

Some controls reserve specific keys for their own behavior. When the focused
control reserves a key, FocusLoop does not use that key for loop navigation or
shortcuts. A focusable [role="separator"] reserves ArrowLeft, ArrowRight, Home
and End, so it can be resized from the keyboard.

A loop inside another's element (a submenu placed in its parent menu) leaves
these keys to the outermost one. Each keeps its own listener, so a loop can be
moved in and out of another, as a menu opened from more than one place is.

exitKeys lets keyboard navigation deactivate a loop with source
"programmatic".

  interactionManager.registerLoop(menu, {
      exitKeys: ['Escape', 'Alt+ArrowUp', 'InlineArrowLeft'],
      exitSelector: openerButton,
  });

Supported forms include normal KeyboardEvent.code values such as Escape and
ArrowUp, modifier forms such as Alt+ArrowUp and Ctrl+ArrowLeft, and inline
arrow aliases:

  InlineArrowLeft
  InlineArrowRight

Inline aliases follow text direction. In RTL, physical left/right arrows are
mapped to the opposite inline direction.

Exit keys are checked as the key travels down to the focused control (a
capture listener on the loop), in every focus mode, so:

  - a control inside the loop cannot stop an exit key with stopPropagation()
  - a loop reached with the mouse (default mode) can be left from the
    keyboard too

The key then carries on to the control and the page as usual. Exit keys are
left alone when:

  - the focused control reserves the key (Left and Right in a text box, so
    InlineArrowLeft moves the cursor there rather than leaving a menu)
  - the key is Escape and the focused control is a text box (an input of
    text or search, a textarea, contenteditable) or has its popup open
    (aria-expanded="true"), so Escape goes to the control first. If the
    control takes it (calls preventDefault(), as a search box clearing its
    text or a dropdown closing does), the loop stays; if not (an empty box, a
    menu item with its submenu open), the loop is left as the key comes back
    up. A control that stops Escape from bubbling keeps its loop from seeing
    it at all

With KeyTips showing, the loop is still asked first. It can decline by
cancelling its deactivate (the backstage does while the KeyTip path is inside
it), and Escape then steps back along the KeyTip path instead.

Exit keys apply to the innermost loop around the focus, so Escape in a
submenu leaves the submenu, not the whole menu.

closeFocusMode: 'default' puts focus back on the default focus control
(interactionManager.setDefaultFocusControl()) when the loop closes without
passing focus to an exit selector, even if the mode was already default.
A loop closed by focus moving elsewhere (a focus-transfer deactivation, as
when focus goes into a dropdown opened from the loop) doesn't apply its
closeFocusMode: the mode is set for where focus went, as for any focus
change, and setting the default mode would take focus straight back to the
default control.


Loop parts
----------

A loop is one root element, but some regions belong together without
sharing a parent, such as a toolbar and a row of fields elsewhere in the
page. The parts option adds elements outside the root to the loop:

  interactionManager.registerLoop(toolbar, {
      parts: [ fieldRow ],
      exitKeys: ['Escape'],
      closeFocusMode: 'default',
  });

Each part is treated as inside the loop: focus in a part activates the loop,
moving between the root and its parts keeps it active, and the loop
deactivates only when focus leaves all of them. Tab goes through the root's
controls, then each part's in the order given, then round again; the arrow
keys move between them by geometry; exit keys work in any of them.
registry.findLoop() returns the loop for a part as well as for the root.
parts is a JavaScript option only; it has no fl- attribute.


KeyTips
-------

By default, an active modal restricts modal-specific KeyTips to that modal.

Use allowKeyPaths when the modal should allow broader key-path handling:

  interactionManager.registerLoop(backstage, {
      modal: true,
      allowKeyPaths: true,
  });

KeyTip labels and actions are searched inside the active modal when one is
active. Without an active modal, KeyTip handling is document-wide.

Register KeyTips on controls that should show a visible key label during
KeyTip mode:

  keyTips.register(button, {
      key: 'S',
      action: () => save(),
      label: 'Save',
  });

Refresh KeyTips when the visible KeyTip path changes or labels need rebuilding:

  keyTips.update({ keyTipPath: 'F' });

Keyboard shortcuts
------------------

Keyboard shortcuts are executable command bindings such as Ctrl+S, F10, or
Alt+ArrowLeft. They are separate from visible KeyTips:

  shortcuts.register('Ctrl+KeyS', () => save(), 'Save project');

Modal-specific shortcuts can be registered directly through the shortcut
controller by passing the loop's modal id:

  const loop = interactionManager.registerLoop(dialog, { modal: true });
  shortcuts.register('Escape', () => closeDialog(), 'Close dialog', true, loop.modalId);

Shortcuts while a text box has focus:

A combination with Ctrl (or Cmd) or Alt, and a function key, works as a
shortcut even while a text box has focus, except the combinations a text box
uses for editing (Ctrl+A/C/V/X/Z/Y, Ctrl+Shift+Z/V, Ctrl or Alt with the
arrows, Ctrl+Home/End, Ctrl or Alt with Backspace/Delete). These are caught
on the way down (a capture listener on window), so the focused control
neither types them nor can stop them with stopPropagation(). Plain keys,
such as Escape, Enter and the arrows, stay with the text box, and reach the
shortcuts only as before, from outside one. On a Mac, so does Alt (Option)
without Ctrl or Cmd: Option types characters (Option+E starts an é, Option+S
is ß), so Alt+S reaches its shortcut only from outside a text box there.

To keep a shortcut from working while typing, pass whileTyping as false:

  shortcuts.register('Ctrl+KeyK', () => open(), 'Open', true, -1, false);

A key pressed in a frame (the options, the results) whose shortcut belongs to
the main window is passed on to it. The handler is told which frame, as
fromWindow (null for a key pressed in the main window itself). Focus can't be
used to tell: while a frame has it, some browsers report the main window's
focus as the body.

  shortcuts.register('Escape', ({ fromWindow }) => {
      if (fromWindow === optionsFrame.contentWindow)
          hideOptions();
  }, 'Hide analysis options');


Active Loop Reactivation
--------------------

Calling activate() on an already active loop refreshes dynamic activation
options and emits activate again. This is a refresh path, not the normal
activation path.

  loop.activate({
      exitSelector: otherButton,
      closeFocusMode: 'keyboard',
  });

Use this only when the active loop's activation options need to change.


Implementation notes
--------------------

Avoid stale active loops. If focus moves outside a normal focused loop,
FocusLoop should deactivate it. Modal loops are the exception: passive outside
focus is restored into the modal.

Deactivate handlers may take focus ownership. A handler is allowed to focus
elsewhere or activate another loop, and the loop it activates is reconciled
rather than left active with nothing referencing it. Activation requests also
nest, so an activation started from a handler does not cancel out the
activation that triggered it.

Do not treat an active loop root as a normal focused control. Root focus is an
activation/restoration signal. Once the loop is active, focus should be on a
descendant control or in a contained active child loop.

Do not re-activate a loop from inside its own deactivate handler. A loop is
mid-deactivation at that point, so activate() cannot commit and does nothing.
Activate it again after the deactivation completes instead.

Modal close and DOM removal should normally be explicit. Call loop.deactivate() before
hiding/removing UI when there may not be a later focusin event to reconcile
state. Removing the element without deactivating is recovered from rather than
handled: references are released, but deactivate handlers do not run.


Test coverage
-------------

The InteractionManager tests live in:

  client/common/interactionmanager/tests

Run with:

  node ./node_modules/vitest/vitest.mjs run common/interactionmanager/tests

The suite covers normal focusin activation, keyToEnter behavior, modal traps, modal
stacking/restoration, exit selectors, deactivate handlers, cancelled deactivations,
nested loops, active root focus restoration, unregister behavior, and
declarative attributes.
