'use strict';

import interactionManager from '../common/interactionmanager';

import Elem, { ElementData, ElementModel } from './element';
import { h, setRich }  from '../common/htmlelementcreator';

import { flatten } from '../common/utils/addresses';
import { AnalysisStatus } from './analysisstatus';
import type { ResizeTarget } from './resize';
import { addResizeHandles } from './resizehandles';

export interface IImageElementData {
    path: string,
    width: number,
    height: number,
    widthM: number,
    widthB: number,
    heightM: number,
    heightB: number
}

export class Model extends Elem.Model<ElementModel<IImageElementData>> {
    constructor(data?: ElementModel<IImageElementData>) {

    super(data || {
            name: 'name',
            title: '(no title)',
            element: {
                path: '',
                width: 400,
                height: 300,
                widthM: 1,
                widthB: 0,
                heightM: 1,
                heightB: 0
            },
            error: null,
            status: AnalysisStatus.ANALYSIS_COMPLETE,
            options: { },
            stale: false
        });
    }
}

export class View extends Elem.View<Model> {

    $title: HTMLHeadingElement;
    $image: HTMLElement;
    $size: HTMLElement;
    resizeObserver: ResizeObserver;

    updating: boolean = false;

    widthOfImage = -1;
    heightOfImage = -1;
    initalised = false;
    ctrlDown = false;
    atomicChange: NodeJS.Timeout;
    hideSize: NodeJS.Timeout;
    manualResize = false;


    constructor(model: Model, data: ElementData) {
        super(model, data);

        this.classList.add('jmv-results-image');

        let imageId = interactionManager.nextAriaId('image');
        this.setAttribute('role', 'group');
        this.setAttribute('aria-labelledby', imageId);

        const $status = h('div', { class: 'jmv-results-image-status-indicator' });
        this.prepend($status);
        
        this.$title = h(`h${this.level+1}` as keyof HTMLElementTagNameMap, { id: imageId, class: 'jmv-results-image-title' }) as HTMLHeadingElement;
        this.prepend(this.$title);

        if (this.model === null)
            this.model = new Model();

        let address = flatten(this.address());
        this.$image = h('div', { class: 'jmv-results-image-image', 'data-address': encodeURI(address) });
        this.append(this.$image);
        this.$image.setAttribute('role', 'img');
        this.$image.setAttribute('aria-labelledby', imageId);

        this.addEventListener('keyup', (event: KeyboardEvent) => {
            if (event.ctrlKey) 
                this.manualResize = false;
        })

        this.addEventListener('keydown', (event: KeyboardEvent) => {
            if (event.ctrlKey) {
                if (this.initalised === false)
                    this.resizeObserver.observe(this.$image);

                if (event.key === 'ArrowUp') {
                    this.manualResize = true;
                    this.atomicSizeChange(parseInt(this.$image.style.width), parseInt(this.$image.style.height) - 10);
                    event.stopPropagation();
                    event.preventDefault();
                }
                else if (event.key === 'ArrowDown') {
                    this.manualResize = true;
                    this.atomicSizeChange(parseInt(this.$image.style.width), parseInt(this.$image.style.height) + 10);
                    event.stopPropagation();
                    event.preventDefault();
                }
                else if (event.key === 'ArrowLeft') {
                    this.manualResize = true;
                    this.atomicSizeChange(parseInt(this.$image.style.width) - 10, parseInt(this.$image.style.height));
                    event.stopPropagation();
                    event.preventDefault();
                }
                else if (event.key === 'ArrowRight') {
                    this.manualResize = true;
                    this.atomicSizeChange(parseInt(this.$image.style.width) + 10, parseInt(this.$image.style.height));
                    event.stopPropagation();
                    event.preventDefault();
                }
                
            }
        });

        this.$size = h('div', { class: 'size-display ignore-html' });
        this.append(this.$size);

        window.addEventListener('keydown', e => {
            if (e.key === 'Control') 
                this.ctrlDown = true;
        });

        window.addEventListener('keyup', e => {
            if (e.key === 'Control') 
                this.ctrlDown = false;
        });

        this.resizeObserver = new ResizeObserver((entries) => {
            for (const entry of entries) {
                this.$image.style.backgroundSize = '';

                const different = this.widthOfImage !== entry.contentRect.width || this.heightOfImage !== entry.contentRect.height;
                this.widthOfImage = entry.contentRect.width;
                this.heightOfImage = entry.contentRect.height;
                
                if (this.initalised) {
                    if (this.manualResize)
                        this.$size.style.opacity = '1';

                    if (this.hideSize)
                        clearTimeout(this.hideSize);
                    this.hideSize = setTimeout(() => {
                        this.$size.style.opacity = '0';
                    }, 1000);
                    

                    this.updateSizeDisplay();
                    if (different && this.manualResize) {
                        //interactionManager.announce(_('Image size {width} by {height}', { width: this.widthOfImage, height: this.heightOfImage }));
                        this.updating = true;
                    }
                }

                this.initalised = true;
            }
        });

        this.applyScaleValues = this.applyScaleValues.bind(this);
        addResizeHandles(this, {
            element: () => this.$image,
            focus: () => {
                if (this.atomicChange) clearTimeout(this.atomicChange);
                this.manualResize = false;
                this.updating = false;
                this.focus({ preventScroll: true });
            },
            commit: (width, height) => this.getResizeTarget().apply(width, height),
            feedback: (width, height, active) => {
                this.$image.style.backgroundSize = '';
                this.$size.innerText = `${Math.round(width)} x ${Math.round(height)}`;
                this.$size.style.opacity = active ? '1' : '0';
            },
        });
    }

    atomicSizeChange(width: number, height: number) {
        this.$image.style.height = `${height}px`;
        this.$image.style.width = `${width}px`;
        if (this.atomicChange)
            clearTimeout(this.atomicChange);
        this.atomicChange = setTimeout(() => {
            this.applyScaleValues();
        }, 500);
    }

    getResizeTarget(): ResizeTarget {
        return {
            size: () => this.$image.getBoundingClientRect(),
            apply: (width, height) => {
                if (this.atomicChange) clearTimeout(this.atomicChange);
                // Begin observing before applying an explicit size so later
                // pointer/keyboard resizing continues from the same geometry.
                this.resizeObserver.observe(this.$image);
                this.$image.style.width = `${width}px`;
                this.$image.style.height = `${height}px`;
                this.widthOfImage = width;
                this.heightOfImage = height;
                this.manualResize = false;
                this.updating = false;
                this.updateScaleValues(width, height);
            },
            focus: () => { if (this.isConnected) this.focus({ preventScroll: true }); },
        };
    }

    disconnectedCallback() {
        this.resizeObserver.unobserve(this.$image);
    }

    connectedCallback() {
        this.render();
    }

    updateSizeDisplay() {
        const step = 10;
        const width  = Math.round(this.widthOfImage  / step) * step;
        const height = Math.round(this.heightOfImage / step) * step;
        this.$size.innerText = `${width} x ${height}`;
    }

    applyScaleValues() {
        this.manualResize = false;
        
        if (this.updating) {
            const step = 10;
            if (this.ctrlDown === false && (this.widthOfImage % step !== 0 || this.heightOfImage % step !== 0)) {
                
                this.widthOfImage  = Math.round(this.widthOfImage  / step) * step;
                this.heightOfImage = Math.round(this.heightOfImage / step) * step;

                this.$image.style.width  = this.widthOfImage  + 'px';
                this.$image.style.height = this.heightOfImage + 'px';
            }
            this.updateScaleValues(this.widthOfImage, this.heightOfImage);
            this.updating = false;
        }
    }

    updateScaleValues(widthOfImage: number, heightOfImage: number) {
        let element = this.model.attributes.element

        let widthM = element.widthM === 0 ? widthOfImage : element.widthM;
        let heightM = element.heightM === 0 ? heightOfImage : element.heightM;

        const widthScale = (widthOfImage - element.widthB) / widthM;
        const heightScale = (heightOfImage - element.heightB) / heightM;

        window.setParam(this.address(), { widthScale, heightScale });

        interactionManager.announce(_('Image resized to {width} by {height}', { width: widthOfImage, height: heightOfImage }));
    }

    type() {
        return 'Image';
    }

    label() {
        return _('Image');
    }


    addonMarkHost(): HTMLElement | null {
        return this.$title ?? null;
    }

    render() {
        if (this.$title) {
            if (this.model.attributes.title) {
                setRich(this.$title, this.model.attributes.title);
                this.$title.style.display = '';
            }
            else {
                this.$title.textContent = '';
                this.$title.style.display = 'none';
            }
        }

        if (this.model.attributes.status === 1)
            this.setAttribute('data-status', 'inited');
        else if (this.model.attributes.status === 2)
            this.setAttribute('data-status', 'running');
        else if (this.model.attributes.status === 5)
            this.setAttribute('data-status', 'running');
        else
            this.removeAttribute('data-status');

        let address = flatten(this.address());

        let element = this.model.attributes.element;

        let backgroundImage = 'none';
        if (element.path) {
            let url = 'res/' + element.path;
            url = url.replace(/\"/g, '&quot;');
            backgroundImage = "url('" + url + "')";
        }

        this.$image.style.backgroundImage = backgroundImage;
        this.$image.style.width = element.width + 'px';
        this.$image.style.height = element.height + 'px';
        this.$image.style.backgroundSize = element.width + 'px';
    }
}

customElements.define('jmv-results-image', View);

export default { Model, View };
