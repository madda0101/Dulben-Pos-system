import express from "express";
import { createServer as createViteServer } from "vite";
import path from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import multer from "multer";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const db = new Database("pos.db");
const JWT_SECRET = "dulben-secret-key-123";

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    email TEXT UNIQUE,
    password TEXT,
    role TEXT CHECK(role IN ('manager', 'staff'))
  );

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    photo_url TEXT
  );

  CREATE TABLE IF NOT EXISTS variants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER,
    weight TEXT CHECK(weight IN ('50g', '100g', '250g', '500g', '1kg')),
    barcode TEXT UNIQUE,
    price REAL DEFAULT 0,
    stock INTEGER DEFAULT 0,
    FOREIGN KEY(product_id) REFERENCES products(id)
  );

  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    customer_type TEXT CHECK(customer_type IN ('normal', 'wholesale')),
    total_amount REAL,
    total_discount REAL DEFAULT 0,
    total_commission REAL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(user_id) REFERENCES users(id)
  );

  CREATE TABLE IF NOT EXISTS sale_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER,
    variant_id INTEGER,
    quantity INTEGER,
    price_at_sale REAL,
    discount REAL DEFAULT 0,
    commission REAL DEFAULT 0,
    FOREIGN KEY(sale_id) REFERENCES sales(id),
    FOREIGN KEY(variant_id) REFERENCES variants(id)
  );
`);

// Seed Manager
const manager = db.prepare("SELECT * FROM users WHERE email = ?").get("Dulbenspices@gmail.com");
if (!manager) {
  db.prepare("INSERT INTO users (username, email, password, role) VALUES (?, ?, ?, ?)").run(
    "Manager",
    "Dulbenspices@gmail.com",
    "Dulben123@",
    "manager"
  );
}

const app = express();
app.use(express.json());
app.use(cookieParser());

// Multer setup for photos
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = "./uploads";
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + path.extname(file.originalname));
  },
});
const upload = multer({ storage });
app.use("/uploads", express.static("uploads"));

// Auth Middleware
const authenticate = (req: any, res: any, next: any) => {
  const token = req.cookies.token;
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    res.status(401).json({ error: "Invalid token" });
  }
};

const isManager = (req: any, res: any, next: any) => {
  if (req.user.role !== "manager") return res.status(403).json({ error: "Forbidden" });
  next();
};

// API Routes
app.post("/api/login", (req, res) => {
  const { email, password } = req.body;
  const user: any = db.prepare("SELECT * FROM users WHERE email = ? OR username = ?").get(email, email);
  if (user && user.password === password) {
    const token = jwt.sign({ id: user.id, role: user.role, username: user.username }, JWT_SECRET);
    res.cookie("token", token, { httpOnly: true, secure: true, sameSite: "none" });
    res.json({ id: user.id, username: user.username, role: user.role });
  } else {
    res.status(401).json({ error: "Invalid credentials" });
  }
});

app.post("/api/logout", (req, res) => {
  res.clearCookie("token");
  res.json({ success: true });
});

app.get("/api/me", authenticate, (req: any, res) => {
  res.json(req.user);
});

// User Management (Manager only)
app.get("/api/users", authenticate, isManager, (req, res) => {
  const users = db.prepare("SELECT id, username, email, role FROM users WHERE role = 'staff'").all();
  res.json(users);
});

app.post("/api/users", authenticate, isManager, (req, res) => {
  const { username, password } = req.body;
  try {
    db.prepare("INSERT INTO users (username, password, role) VALUES (?, ?, 'staff')").run(username, password);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: "Username already exists" });
  }
});

// Inventory Management
app.get("/api/products", authenticate, (req, res) => {
  const products = db.prepare("SELECT * FROM products").all();
  const result = products.map((p: any) => {
    const variants = db.prepare("SELECT * FROM variants WHERE product_id = ?").all(p.id);
    return { ...p, variants };
  });
  res.json(result);
});

app.post("/api/products", authenticate, isManager, upload.single("photo"), (req, res) => {
  const { name } = req.body;
  const photo_url = req.file ? `/uploads/${req.file.filename}` : null;
  const info = db.prepare("INSERT INTO products (name, photo_url) VALUES (?, ?)").run(name, photo_url);
  const productId = info.lastInsertRowid;

  // Create default variants
  const weights = ["50g", "100g", "250g", "500g", "1kg"];
  const stmt = db.prepare("INSERT INTO variants (product_id, weight, barcode) VALUES (?, ?, ?)");
  weights.forEach((w) => {
    stmt.run(productId, w, `BAR-${productId}-${w}`);
  });

  res.json({ id: productId });
});

app.put("/api/variants/:id", authenticate, isManager, (req, res) => {
  const { price, stock, barcode } = req.body;
  db.prepare("UPDATE variants SET price = ?, stock = ?, barcode = ? WHERE id = ?").run(
    price,
    stock,
    barcode,
    req.params.id
  );
  res.json({ success: true });
});

// Sales
app.post("/api/sales", authenticate, (req: any, res) => {
  const { customer_type, items } = req.body;
  
  let totalAmount = 0;
  let totalDiscount = 0;
  let totalCommission = 0;

  items.forEach((item: any) => {
    const lineTotal = (item.price * item.quantity) - (item.discount || 0) + (item.commission || 0);
    totalAmount += lineTotal;
    totalDiscount += (item.discount || 0);
    totalCommission += (item.commission || 0);
  });

  const info = db.prepare("INSERT INTO sales (user_id, customer_type, total_amount, total_discount, total_commission) VALUES (?, ?, ?, ?, ?)").run(
    req.user.id,
    customer_type,
    totalAmount,
    totalDiscount,
    totalCommission
  );
  const saleId = info.lastInsertRowid;

  const stmt = db.prepare("INSERT INTO sale_items (sale_id, variant_id, quantity, price_at_sale, discount, commission) VALUES (?, ?, ?, ?, ?, ?)");
  const updateStock = db.prepare("UPDATE variants SET stock = stock - ? WHERE id = ?");

  items.forEach((item: any) => {
    stmt.run(saleId, item.variant_id, item.quantity, item.price, item.discount || 0, item.commission || 0);
    updateStock.run(item.quantity, item.variant_id);
  });

  res.json({ id: saleId });
});

// Reports (Manager only)
app.get("/api/reports/daily", authenticate, isManager, (req, res) => {
  const date = req.query.date || new Date().toISOString().split("T")[0];
  const sales = db.prepare(`
    SELECT s.*, u.username as staff_name 
    FROM sales s 
    JOIN users u ON s.user_id = u.id 
    WHERE date(s.created_at) = ?
  `).all(date);

  const items = db.prepare(`
    SELECT si.*, v.weight, p.name as product_name
    FROM sale_items si
    JOIN variants v ON si.variant_id = v.id
    JOIN products p ON v.product_id = p.id
    JOIN sales s ON si.sale_id = s.id
    WHERE date(s.created_at) = ?
  `).all(date);

  res.json({ sales, items });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
  }

  app.listen(3000, "0.0.0.0", () => {
    console.log("Server running on http://localhost:3000");
  });
}

startServer();
