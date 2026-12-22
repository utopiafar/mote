package dev.mote.collector;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;

/** Keep jdk.httpserver types out of the Android Kotlin boot classpath. */
final class LoopbackHttpServer implements Closeable {
    interface Handler { void handle(Request request) throws IOException; }

    static final class Request {
        private final HttpExchange exchange;
        Request(HttpExchange exchange) { this.exchange = exchange; }
        String getPath() { return exchange.getRequestURI().getPath(); }
        String getRequestMethod() { return exchange.getRequestMethod(); }
        String header(String key) { return exchange.getRequestHeaders().getFirst(key); }
        InputStream getRequestBody() { return exchange.getRequestBody(); }
        void respond(int code, byte[] bytes) throws IOException {
            if (bytes == null) {
                exchange.sendResponseHeaders(code, -1);
                return;
            }
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(code, bytes.length);
            exchange.getResponseBody().write(bytes);
        }
    }

    private final HttpServer server;
    LoopbackHttpServer(Handler handler) throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) { handler.handle(new Request(exchange)); }
        });
        server.start();
    }
    int getPort() { return server.getAddress().getPort(); }
    @Override public void close() { server.stop(0); }
}
