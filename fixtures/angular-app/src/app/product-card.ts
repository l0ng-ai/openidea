import { Component, input, signal } from "@angular/core";

/** Inline template and inline styles: both are highlighted in their own language. */
@Component({
  selector: "app-product-card",
  template: `
    <article class="card" [class.selected]="selected()">
      <h2 class="title">{{ name() }}</h2>
      <p class="price">{{ price() }}</p>
      @if (selected()) {
        <span class="badge">In cart</span>
      }
      <button type="button" (click)="selected.set(!selected())">Add to cart</button>
    </article>
  `,
  styles: [
    `
      :host {
        display: block;
      }
      .card {
        padding: 16px;
        border: 1px solid #d0d7de;
        border-radius: 8px;
        background: rgb(245, 247, 250);
      }
      .card.selected {
        border-color: #3871e1;
      }
    `,
    `
      .title:hover {
        color: #3871e1;
      }
      @media (max-width: 600px) {
        .card {
          padding: 8px;
        }
      }
    `,
  ],
})
export class ProductCard {
  readonly name = input.required<string>();
  readonly price = input.required<number>();
  readonly selected = signal(false);
}
