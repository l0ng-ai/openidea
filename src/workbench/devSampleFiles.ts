/**
 * Text contents of the plain-browser sample project, as a leaf module so the
 * boot-time dev sample (`workbench/devSamples`) can seed the editor's in-memory
 * docs without pulling the project tree's imports into startup. Never loaded
 * under Tauri or in production builds.
 */
import { joinPath } from "@/features/project-tree/paths";

export function sampleDevFiles(root: string): Record<string, string> {
  const f = (rel: string, content: string) => [joinPath(root, rel), content] as const;
  return Object.fromEntries([
    f(
      "src/main/kotlin/com/acme/orders/model/Order.kt",
      `package com.acme.orders.model

data class Order(
    val id: Long,
    val customer: String,
    val status: OrderStatus,
    val total: Double,
)
`,
    ),
    f(
      "src/main/kotlin/com/acme/orders/model/OrderStatus.kt",
      `package com.acme.orders.model

enum class OrderStatus {
    NEW,
    PAID,
    SHIPPED,
    CANCELLED,
}
`,
    ),
    f(
      "src/main/kotlin/com/acme/orders/service/OrderService.kt",
      `package com.acme.orders.service

import com.acme.orders.model.Order
import com.acme.orders.model.OrderStatus
import org.springframework.stereotype.Service

@Service
class OrderService {

    private val orders = mutableListOf<Order>()

    fun find(status: OrderStatus?): List<Order> =
        orders.filter { status == null || it.status == status }

    fun create(customer: String, total: Double): Order {
        val order = Order(orders.size + 1L, customer, OrderStatus.NEW, total)
        orders += order
        return order
    }

    /** Cancel 之前必须仍是 NEW，否则抛 IllegalStateException（用异常断点可以直接停在抛出点）。 */
    fun cancel(id: Long): Order {
        val order = orders.firstOrNull { it.id == id }
            ?: throw IllegalStateException("no such order: $id")
        check(order.status == OrderStatus.NEW) { "order $id is \${order.status}, only NEW can be cancelled" }
        val cancelled = order.copy(status = OrderStatus.CANCELLED)
        orders[orders.indexOf(order)] = cancelled
        return cancelled
    }
}
`,
    ),
    f(
      "src/main/kotlin/com/acme/orders/OrderController.kt",
      `package com.acme.orders

import com.acme.orders.model.OrderStatus
import com.acme.orders.service.OrderService
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/api/orders")
class OrderController(private val service: OrderService) {

    // Paged order lookup, optionally filtered by status
    @GetMapping
    fun list(
        @RequestParam status: OrderStatus?,
        @RequestParam page: Int = 0,
        @RequestParam size: Int = 20
    ): List<*> = service.find(status)

    @PostMapping
    fun create(@RequestBody req: Map<String, String>): Order = service.create(req.getValue("customer"), req.getValue("total").toDouble())
}
`,
    ),
    f(
      "src/main/kotlin/com/acme/orders/OrderApplication.kt",
      `package com.acme.orders

import org.springframework.boot.autoconfigure.SpringBootApplication
import org.springframework.boot.runApplication

@SpringBootApplication
class OrderApplication

/** 入口：调试时在这里打断点，或直接 Debug 启动。 */
fun main(args: Array<String>) {
    runApplication<OrderApplication>(*args)
}
`,
    ),
    f(
      "src/test/kotlin/com/acme/orders/OrderControllerTest.kt",
      `package com.acme.orders

import com.acme.orders.model.OrderStatus
import com.acme.orders.service.OrderService
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class OrderControllerTest {

    private val service = OrderService()

    @Test
    fun createAndFind() {
        val order = service.create("alice", 99.0)
        assertEquals(listOf(order), service.find(OrderStatus.NEW))
        assertEquals(emptyList(), service.find(OrderStatus.CANCELLED))
    }

    @Test
    fun cancelThrowsForShippedOrder() {
        val order = service.create("bob", 1.0)
        service.cancel(order.id)
        assertFailsWith<IllegalStateException> { service.cancel(order.id) }
    }
}
`,
    ),
    f(
      "App.tsx",
      `export function App() {
  return (
    <div>
      <b>x</b>
    </div>
  );
}
`,
    ),
  ]);
}
