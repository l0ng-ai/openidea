import { Component } from "@angular/core";
import { ProductCard } from "./product-card";
import { OrderSummary } from "./order-summary";

@Component({
  selector: "app-root",
  imports: [ProductCard, OrderSummary],
  template: `
    <main>
      <app-product-card name="Desk lamp" [price]="39.95" />
      <app-order-summary [items]="3" [total]="119.85" />
    </main>
  `,
  styles: `
    main {
      display: grid;
      gap: 16px;
      max-width: 480px;
      margin: 32px auto;
    }
  `,
})
export class App {}
