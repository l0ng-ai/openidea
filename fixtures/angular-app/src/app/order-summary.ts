import { Component, input } from "@angular/core";

/** External template and stylesheet, for comparison with `product-card.ts`. */
@Component({
  selector: "app-order-summary",
  templateUrl: "./order-summary.html",
  styleUrl: "./order-summary.css",
})
export class OrderSummary {
  readonly items = input.required<number>();
  readonly total = input.required<number>();
}
