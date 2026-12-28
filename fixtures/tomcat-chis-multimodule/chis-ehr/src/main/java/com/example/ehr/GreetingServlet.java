package com.example.ehr;

import javax.servlet.http.HttpServlet;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicInteger;

public class GreetingServlet extends HttpServlet {
    // Survive HotSwap of dependency classes; reset on a webapp reload or redeploy.
    private static final long BOOT_MS = System.currentTimeMillis();
    private static final AtomicInteger HITS = new AtomicInteger();

    @Override
    protected void doGet(HttpServletRequest request, HttpServletResponse response) throws IOException {
        String name = request.getParameter("name");
        if (name == null || name.isEmpty()) name = "Tomcat";
        response.setContentType("text/plain;charset=UTF-8");
        response.getWriter().println(
                EhrService.greet(name) + " [boot=" + BOOT_MS + " hits=" + HITS.incrementAndGet() + "]");
    }
}
