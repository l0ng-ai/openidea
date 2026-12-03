package com.example.shop;

import org.springframework.stereotype.Service;

@Service
public class OrderService {
    public String place(String item) {
        return "order:" + item;
    }
}
