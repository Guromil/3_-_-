declare module '*plan-editor.mjs' {
  export function readFloorImage(file: File): Promise<{data:string;ratio:number}>;
  export function drawPlan(floors: unknown[], target: HTMLElement): void;
  export function createPlanEditor(target: HTMLElement, options: {
    canvas: HTMLElement;
    floorCount: () => number;
    matchingTemplates?: boolean;
  }): { load(floors: unknown[]): void; value(): unknown[]; destroy(): void };
}

declare module '*plans.mjs' {
  export function validatePlan(floors: unknown[], floorCount: number): unknown[];
}
