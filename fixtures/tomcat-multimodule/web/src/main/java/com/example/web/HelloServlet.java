package com.example.web;

import com.example.service.GreetingService;

import javax.servlet.annotation.WebServlet;
import javax.servlet.http.HttpServlet;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicInteger;

@WebServlet("/hello")
public class HelloServlet extends HttpServlet {
    // Survive HotSwap of dependency classes; reset on a webapp reload or redeploy.
    private static final long BOOT_MS = System.currentTimeMillis();
    private static final AtomicInteger HITS = new AtomicInteger();

    private final GreetingService service = new GreetingService();

    @Override
    protected void doGet(HttpServletRequest req, HttpServletResponse resp) throws IOException {
        String name = req.getParameter("name");
        resp.setContentType("text/plain;charset=UTF-8");
        resp.getWriter().println(
                service.greet(name == null ? "Tomcat" : name)
                        + " [boot=" + BOOT_MS + " hits=" + HITS.incrementAndGet() + "]");
    }
}
