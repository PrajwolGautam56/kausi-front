import { NextResponse } from "next/server";
import { z } from "zod";
import { connectDB, isDemoMode } from "@/lib/db";
import { BookingModel, ContentModel, RateModel } from "@/lib/models";
import { memoryStore } from "@/lib/memory";
import { requireAdmin } from "@/lib/auth";

const guestFields = {
  guestName: z.string().min(2).max(100),
  email: z.email(),
  phone: z.string().min(7).max(30),
  specialRequests: z.string().max(1000).optional(),
  source: z.enum(["website", "walk-in", "phone", "partner"]).default("website"),
  status: z.enum(["pending", "confirmed", "checked-in", "completed", "cancelled"]).optional(),
};

const roomBookingSchema = z.object({
  ...guestFields,
  bookingType: z.literal("room"),
  roomId: z.string().min(1),
  checkIn: z.iso.date(),
  checkOut: z.iso.date(),
  adults: z.number().int().min(1).max(12),
  children: z.number().int().min(0).max(8).default(0),
  rooms: z.number().int().min(1).max(6).default(1),
});

const hallBookingSchema = z.object({
  ...guestFields,
  bookingType: z.literal("hall"),
  eventType: z.string().min(2).max(100),
  eventDate: z.iso.date(),
  eventTime: z.string().min(1).max(30),
  expectedGuests: z.number().int().min(1).max(500),
});

const bookingSchema = z.discriminatedUnion("bookingType", [roomBookingSchema, hallBookingSchema]);

export async function GET() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (isDemoMode()) return NextResponse.json({ bookings: memoryStore.bookings, demoMode: true });
  await connectDB();
  const bookings = await BookingModel.find({}).sort({ createdAt: -1 }).lean();
  return NextResponse.json({ bookings, demoMode: false });
}

export async function POST(request: Request) {
  const raw = await request.json();
  const parsed = bookingSchema.safeParse({ ...raw, bookingType: raw.bookingType || "room" });
  if (!parsed.success) return NextResponse.json({ error: "Please check the booking details", details: parsed.error.flatten() }, { status: 400 });
  const reference = `HK-${new Date().getFullYear().toString().slice(-2)}${Math.random().toString(10).slice(2, 8)}`;
  if (parsed.data.bookingType === "hall") {
    const hallBooking = {
      ...parsed.data,
      reference,
      roomId: "event-hall",
      roomName: "Hotel Kausi Event Hall",
      checkIn: parsed.data.eventDate,
      checkOut: parsed.data.eventDate,
      adults: parsed.data.expectedGuests,
      children: 0,
      rooms: 1,
      status: parsed.data.status || "pending",
      total: 0,
      createdAt: new Date().toISOString(),
    };
    if (isDemoMode()) {
      const saved = { ...hallBooking, id: crypto.randomUUID() };
      memoryStore.bookings.unshift(saved);
      return NextResponse.json({ booking: saved, demoMode: true }, { status: 201 });
    }
    await connectDB();
    const saved = await BookingModel.create(hallBooking);
    return NextResponse.json({ booking: saved.toObject(), demoMode: false }, { status: 201 });
  }
  const roomBooking = roomBookingSchema.parse(parsed.data);
  if (roomBooking.checkOut <= roomBooking.checkIn) return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  let room = memoryStore.content.rooms.find((r) => r.id === roomBooking.roomId);
  let existing: Array<{ checkIn: string; checkOut: string; rooms?: number }> = [];
  let overrides: Array<{ date: string; price: number; availableRooms: number; closed?: boolean }> = [];
  if (isDemoMode()) {
    existing = memoryStore.bookings.filter((b) => b.roomId === roomBooking.roomId && ["confirmed", "checked-in"].includes(b.status || "") && b.checkIn < roomBooking.checkOut && b.checkOut > roomBooking.checkIn);
    overrides = memoryStore.rates.filter((r) => r.roomId === roomBooking.roomId && r.date >= roomBooking.checkIn && r.date < roomBooking.checkOut);
  } else {
    await connectDB();
    const [contentDoc, bookingDocs, rateDocs] = await Promise.all([
      ContentModel.findOne({ key: "main" }).lean(),
      BookingModel.find({ roomId: roomBooking.roomId, status: { $in: ["confirmed", "checked-in"] }, checkIn: { $lt: roomBooking.checkOut }, checkOut: { $gt: roomBooking.checkIn } }, { checkIn: 1, checkOut: 1, rooms: 1 }).lean(),
      RateModel.find({ roomId: roomBooking.roomId, date: { $gte: roomBooking.checkIn, $lt: roomBooking.checkOut } }).lean(),
    ]);
    room = (contentDoc?.payload?.rooms || memoryStore.content.rooms).find((r: { id: string }) => r.id === roomBooking.roomId);
    existing = bookingDocs as unknown as typeof existing;
    overrides = rateDocs as unknown as typeof overrides;
  }
  if (!room) return NextResponse.json({ error: "Selected room type is not available" }, { status: 404 });
  const stayDates: string[] = [];
  for (let cursor = new Date(`${roomBooking.checkIn}T00:00:00Z`); cursor < new Date(`${roomBooking.checkOut}T00:00:00Z`); cursor = new Date(cursor.getTime() + 86400000)) stayDates.push(cursor.toISOString().slice(0, 10));
  const unavailableDate = stayDates.find((date) => {
    const rule = overrides.find((r) => r.date === date);
    if (rule?.closed) return true;
    const inventory = rule?.availableRooms ?? room.availableRooms;
    const committed = existing.filter((b) => b.checkIn <= date && b.checkOut > date).reduce((sum, b) => sum + (b.rooms || 1), 0);
    return inventory - committed < roomBooking.rooms;
  });
  if (unavailableDate) return NextResponse.json({ error: `The selected room is not available on ${unavailableDate}. Please choose different dates or contact the hotel.` }, { status: 409 });
  const stayTotal = stayDates.reduce((sum, date) => sum + (overrides.find((r) => r.date === date)?.price ?? room.price), 0) * roomBooking.rooms;
  const booking = { ...roomBooking, reference, roomName: room.name, status: roomBooking.status || "pending", total: stayTotal, createdAt: new Date().toISOString() };
  if (isDemoMode()) { const saved = { ...booking, id: crypto.randomUUID() }; memoryStore.bookings.unshift(saved); return NextResponse.json({ booking: saved, demoMode: true }, { status: 201 }); }
  const saved = await BookingModel.create(booking);
  return NextResponse.json({ booking: saved.toObject(), demoMode: false }, { status: 201 });
}
