'use strict';

export function s6e(x) {
    return x.replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export function contextMenuListener(element, callback) {

    element.addEventListener('contextmenu', (event) => {
        return callback(event);
    }); // needed for ipads as well because the results panel simulates contextmenu events

    if (window.navigator.platform.indexOf("Win") === -1) {  // not windows
        element.addEventListener('keydown', (event) => {
            if (event.shiftKey && event.code === 'F10') {  // add shift -> F10 shortcut for context menu
                event.pageX = event.target.offsetLeft + (event.target.offsetWidth / 2);
                event.pageY = event.target.offsetTop + (event.target.offsetHeight / 2);

                let clientRect = event.target.getBoundingClientRect();
                event.clientX = clientRect.left + (clientRect.width / 2);
                event.clientY = clientRect.top  + (clientRect.height / 2);

                const clickEvent = new MouseEvent('contextmenu', {
                    view: window,
                    bubbles: true,
                    cancelable: true,
                    pageX: event.target.offsetLeft + (event.target.offsetWidth / 2),
                    pageY: event.target.offsetTop + (event.target.offsetHeight / 2),
                    clientX: clientRect.left + (clientRect.width / 2),
                    clientY: clientRect.top  + (clientRect.height / 2),
                    //screenX: event.screenX,
                    //screenY: event.screenY
                });

                event.preventDefault();
                event.stopPropagation();
                callback.call(this, clickEvent);
            }
        });
    }

    if (['iPad Simulator',
        'iPhone Simulator',
        'iPod Simulator',
        'iPad',
        'iPhone',
        'iPod',
    ].includes(navigator.platform)
        // iPad on iOS 13 detection
        || (navigator.userAgent.includes('Mac') && 'ontouchend' in document))
        {
        let rightClickTimeout = null;
        let cancelRightClick = (event) => {
            element.removeEventListener('pointerup', cancelRightClick);
            element.removeEventListener('pointercancel', cancelRightClick);
            element.removeEventListener('pointermove', cancelRightClick);
            if (rightClickTimeout) {
                clearTimeout(rightClickTimeout);
                rightClickTimeout = null;
            }
        };

        // letting go would be a click, and on the menu where that's come up under
        // the finger
        const skipClick = () => {
            const types = [ 'mousedown', 'mouseup', 'click' ];
            const skip = (event: Event) => {
                event.preventDefault();
                event.stopImmediatePropagation();
            };
            const stop = () => types.forEach((type) => window.removeEventListener(type, skip, { capture: true }));
            for (const type of types)
                window.addEventListener(type, skip, { capture: true });
            // (it comes a moment after, if it does)
            window.addEventListener('pointerup', () => setTimeout(stop, 100), { capture: true, once: true });
            window.addEventListener('pointerdown', stop, { capture: true, once: true });
        };

        element.addEventListener('pointerdown', event => {
            if (event.pointerType === 'mouse')
                return;
            
            element.addEventListener('pointerup', cancelRightClick);
            element.addEventListener('pointercancel', cancelRightClick);
            element.addEventListener('pointermove', cancelRightClick);
            event.stopPropagation();

            rightClickTimeout = setTimeout(() => {
                rightClickTimeout = null;
                cancelRightClick(event);
                skipClick();
                callback.call(this, event);
            }, 500);
        });
    }
}

export default { s6e, contextMenuListener }
