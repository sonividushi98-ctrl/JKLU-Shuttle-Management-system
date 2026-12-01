const mongoose = require('mongoose');
const Slot = require('../models/Slot');
const Booking = require('../models/Booking');
const Route = require('../models/Route');
const { OFFICIAL_TRIPS } = require('../data/officialTrips');
const defaultRoutes = require('../data/defaultRoutes');
const { sendBookingConfirmationEmail, sendCancellationEmail } = require('../utils/mailer');
const { broadcastSeatBooked, broadcastSeatCancelled } = require('../socket');

// Official JKLU 3 Shuttle Stops
const JKLU_STOPS = [
  {
    id: 'stop-1',
    name: '200 feet bypass',
    displayName: '200 Feet Bypass (Ajmer Road)',
    landmark: 'Heerapura Flyover / Ring Road Crossing',
    etaMinutes: 15,
    distanceKm: 8.5,
    description: 'Quick drop for Ajmer Expressway, Nirman Nagar, and Vaishali West.'
  },
  {
    id: 'stop-2',
    name: 'Elements Mall',
    displayName: 'Elements Mall',
    landmark: 'DCM, Main Ajmer Road',
    etaMinutes: 25,
    distanceKm: 14.0,
    description: 'Central shopping, dining, and transit hub on Ajmer Road.'
  },
  {
    id: 'stop-3',
    name: 'mansarovar metro station',
    displayName: 'Mansarovar Metro Station',
    landmark: 'Gate No. 1 / Pillar 24 (Jaipur Metro Pink Line)',
    etaMinutes: 35,
    distanceKm: 19.5,
    description: 'Fast direct link to Central Jaipur, Sindhi Camp Bus Stand, and Railway Station.'
  }
];

// Bookable trips from the official JKLU timetable (see data/officialTrips.js).
// Seeded into MongoDB when the slots collection is empty, and used directly in memory mode.
const DEFAULT_SLOTS = OFFICIAL_TRIPS.map(t => ({
  ...t,
  days: [...t.days],
  availableStops: [...t.availableStops],
  etaMinutes: { ...t.etaMinutes }
}));

const DEFAULT_ROUTE_IDS = {
  'Route 1': 'route-1',
  'Route 2': 'route-2'
};

// In-memory fallback stores when MongoDB is offline
let memoryBookings = [
  {
    _id: 'mem-bk-1',
    user: '654321098765432109876543',
    passengerName: 'Aarav Sharma',
    passengerRoll: '2023BTECH042',
    passengerEmail: 'aarav.sharma@jklu.edu.in',
    slot: DEFAULT_SLOTS[0],
    slotId: DEFAULT_SLOTS[0]._id,
    stop: 'Mansarovar Metro Station',
    seatNumber: 4,
    date: new Date().toISOString().split('T')[0],
    status: 'Confirmed',
    bookingCode: 'JKLU-481923',
    createdAt: new Date().toISOString()
  },
  {
    _id: 'mem-bk-2',
    user: '654321098765432109876543',
    passengerName: 'Aarav Sharma',
    passengerRoll: '2023BTECH042',
    passengerEmail: 'aarav.sharma@jklu.edu.in',
    slot: DEFAULT_SLOTS[3],
    slotId: DEFAULT_SLOTS[3]._id,
    stop: 'Elements Mall',
    seatNumber: 12,
    date: new Date().toISOString().split('T')[0],
    status: 'Confirmed',
    bookingCode: 'JKLU-719302',
    createdAt: new Date().toISOString()
  }
];

const isDbConnected = () => mongoose.connection.readyState === 1;

// The admin cancellation recorded for a slot on a date, or undefined
const cancellationFor = (slot, date) =>
  slot && Array.isArray(slot.cancelledDates) ? slot.cancelledDates.find(c => c.date === date) : undefined;

// Shared in-memory stores, used by the admin controller's offline fallback.
// These are the same array objects the routes above read and write.
exports.memoryStore = {
  slots: DEFAULT_SLOTS.map(slot => ({ ...slot, routeId: DEFAULT_ROUTE_IDS[slot.routeName] })),
  bookings: memoryBookings,
  routes: defaultRoutes.map((route, index) => ({
    ...route,
    _id: `route-${index + 1}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }))
};
const memoryStore = exports.memoryStore;

exports.getStops = (req, res) => {
  res.json({
    origin: 'JKLU Campus (Near Saraswati Statue / Gate 1)',
    stops: JKLU_STOPS
  });
};

// Only one seeding at a time: two requests arriving together on an empty
// database used to insert the default slots twice.
let seedingSlots = null;

exports.getSlots = async (req, res) => {
  try {
    if (isDbConnected()) {
      let slots = await Slot.find();
      if (!slots || slots.length === 0) {
        // Seed default slots into DB
        if (!seedingSlots) {
          seedingSlots = Slot.insertMany(DEFAULT_SLOTS.map(({ _id, ...s }) => s))
            .finally(() => { seedingSlots = null; });
        }
        await seedingSlots;
        slots = await Slot.find();
      }
      let routes = await Route.find();
      if (!routes.length) {
        await Route.insertMany(defaultRoutes);
        routes = await Route.find();
      }
      const routesByName = new Map(routes.map(route => [route.name, route]));
      return res.json(slots.map(slot => {
        const route = slot.routeId ? routes.find(item => String(item._id) === String(slot.routeId)) : routesByName.get(slot.routeName);
        return route ? {
          ...slot.toObject(),
          routeName: route.name,
          origin: route.origin,
          destination: route.destination,
          availableStops: route.availableStops,
          etaMinutes: route.etaMinutes,
          durationMinutes: route.durationMinutes,
          direction: slot.routeId ? route.direction : slot.direction
        } : slot;
      }));
    }
    // Return memory slots
    const routesById = new Map(memoryStore.routes.map(route => [route._id, route]));
    return res.json(memoryStore.slots.map(slot => {
      const route = routesById.get(slot.routeId) || memoryStore.routes.find(item => item.name === slot.routeName);
      return route ? { ...slot, routeName: route.name, direction: slot.routeId ? route.direction : slot.direction, origin: route.origin, destination: route.destination, availableStops: route.availableStops, etaMinutes: route.etaMinutes, durationMinutes: route.durationMinutes } : slot;
    }));
  } catch (err) {
    console.error('getSlots fallback error:', err.message);
    return res.json(DEFAULT_SLOTS);
  }
};

exports.getBookedSeats = async (req, res) => {
  try {
    const { slotId } = req.params;
    const date = req.query.date || new Date().toISOString().split('T')[0];

    if (isDbConnected()) {
      const bookings = await Booking.find({
        slot: slotId,
        date: date,
        status: 'Confirmed'
      }).select('seatNumber stop');

      const bookedSeats = bookings.map(b => b.seatNumber);
      return res.json({ slotId, date, bookedSeats, count: bookedSeats.length });
    }

    // In-memory filter
    const booked = memoryBookings
      .filter(b => (b.slotId === slotId || b.slot?._id === slotId) && b.date === date && b.status === 'Confirmed')
      .map(b => b.seatNumber);

    return res.json({ slotId, date, bookedSeats: booked, count: booked.length });
  } catch (err) {
    res.status(500).json({ message: 'Error retrieving booked seats', error: err.message });
  }
};

exports.createBooking = async (req, res) => {
  try {
    const {
      userId,
      slotId,
      stop,
      seatNumber,
      date,
      passengerName = 'JKLU Student',
      passengerRoll = '2023BTECH001',
      passengerEmail = 'student@jklu.edu.in'
    } = req.body;

    const bookingDate = date || new Date().toISOString().split('T')[0];
    const parsedSeat = parseInt(seatNumber, 10);

    // Refuse bookings on a date the admin cancelled this shuttle
    const slotForCheck = isDbConnected()
      ? (mongoose.isValidObjectId(slotId) ? await Slot.findById(slotId).select('cancelledDates') : null)
      : DEFAULT_SLOTS.find(s => s._id === slotId);
    const cancellation = cancellationFor(slotForCheck, bookingDate);
    if (cancellation) {
      return res.status(400).json({
        message: `This shuttle has been cancelled for ${bookingDate}: ${cancellation.reason}`
      });
    }

    if (isDbConnected()) {
      // Check existing booking
      const existing = await Booking.findOne({
        slot: slotId,
        seatNumber: parsedSeat,
        date: bookingDate,
        status: 'Confirmed'
      });

      if (existing) {
        return res.status(400).json({ message: `Seat ${parsedSeat} is already booked for this schedule.` });
      }

      const newBooking = new Booking({
        user: mongoose.isValidObjectId(userId) ? userId : undefined,
        passengerName,
        passengerRoll,
        passengerEmail,
        slot: slotId,
        stop,
        seatNumber: parsedSeat,
        date: bookingDate,
        status: 'Confirmed'
      });

      try {
        await newBooking.save();
      } catch (saveErr) {
        // Compound unique index catch for simultaneous booking attempts
        if (saveErr.code === 11000) {
          return res.status(400).json({ message: `Seat ${parsedSeat} is already booked for this schedule.` });
        }
        throw saveErr;
      }

      const populated = await Booking.findById(newBooking._id).populate('slot');

      // Fetch all confirmed seats to broadcast updated availability
      const confirmedBookings = await Booking.find({
        slot: slotId,
        date: bookingDate,
        status: 'Confirmed'
      }).select('seatNumber');
      const bookedSeats = confirmedBookings.map(b => b.seatNumber);

      // Broadcast real-time Socket.IO event ONLY after successful MongoDB save
      broadcastSeatBooked({
        slotId,
        date: bookingDate,
        seatNumber: parsedSeat,
        bookedSeats,
        booking: populated
      });

      sendBookingConfirmationEmail({
        to: populated.passengerEmail,
        passengerName: populated.passengerName,
        bookingCode: populated.bookingCode,
        seatNumber: populated.seatNumber,
        stop: populated.stop,
        date: populated.date,
        slotTime: populated.slot?.time,
        routeName: populated.slot?.routeName,
      }).catch(err => console.warn('[Mailer] Booking email error:', err.message));

      return res.status(201).json({ message: 'Shuttle seat booked successfully!', booking: populated });
    }

    // Fallback in-memory
    const memExisting = memoryBookings.find(
      b => (b.slotId === slotId || b.slot?._id === slotId) &&
           b.seatNumber === parsedSeat &&
           b.date === bookingDate &&
           b.status === 'Confirmed'
    );

    if (memExisting) {
      return res.status(400).json({ message: `Seat ${parsedSeat} is already booked for this schedule.` });
    }

    const targetSlot = DEFAULT_SLOTS.find(s => s._id === slotId) || DEFAULT_SLOTS[0];
    const code = 'JKLU-' + Math.floor(100000 + Math.random() * 900000);

    const memBooking = {
      _id: 'mem-bk-' + Date.now(),
      user: userId || '654321098765432109876543',
      passengerName,
      passengerRoll,
      passengerEmail,
      slot: targetSlot,
      slotId: targetSlot._id,
      stop,
      seatNumber: parsedSeat,
      date: bookingDate,
      status: 'Confirmed',
      bookingCode: code,
      createdAt: new Date().toISOString()
    };

    memoryBookings.unshift(memBooking);

    const memBooked = memoryBookings
      .filter(b => (b.slotId === slotId || b.slot?._id === slotId) && b.date === bookingDate && b.status === 'Confirmed')
      .map(b => b.seatNumber);

    broadcastSeatBooked({
      slotId,
      date: bookingDate,
      seatNumber: parsedSeat,
      bookedSeats: memBooked,
      booking: memBooking
    });

    sendBookingConfirmationEmail({
      to: memBooking.passengerEmail,
      passengerName: memBooking.passengerName,
      bookingCode: memBooking.bookingCode,
      seatNumber: memBooking.seatNumber,
      stop: memBooking.stop,
      date: memBooking.date,
      slotTime: targetSlot?.time,
      routeName: targetSlot?.routeName,
    }).catch(err => console.warn('[Mailer] Booking email error:', err.message));

    return res.status(201).json({ message: 'Shuttle seat booked successfully!', booking: memBooking });
  } catch (err) {
    console.error('createBooking error:', err);
    res.status(500).json({ message: 'Server error booking seat', error: err.message });
  }
};

exports.getMyTrips = async (req, res) => {
  try {
    const { userId } = req.params;

    if (isDbConnected()) {
      const query = mongoose.isValidObjectId(userId) ? { user: userId } : {};
      const bookings = await Booking.find(query).populate('slot').sort({ createdAt: -1 });
      return res.json(bookings);
    }

    // In-memory trips
    const trips = memoryBookings.filter(b => !userId || b.user === userId || userId === 'all');
    return res.json(trips.length > 0 ? trips : memoryBookings);
  } catch (err) {
    res.status(500).json({ message: 'Server error retrieving trips', error: err.message });
  }
};

exports.cancelBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (isDbConnected() && mongoose.isValidObjectId(bookingId)) {
      const booking = await Booking.findById(bookingId).populate('slot');
      if (!booking) {
        return res.status(404).json({ message: 'Booking not found' });
      }
      if (booking.status === 'Cancelled') {
        return res.status(400).json({ message: 'This booking is already cancelled.' });
      }
      booking.status = 'Cancelled';
      await booking.save();

      const slotId = booking.slot?._id || booking.slot;

      // Retrieve updated confirmed booked seats for this schedule
      const remainingBookings = await Booking.find({
        slot: slotId,
        date: booking.date,
        status: 'Confirmed'
      }).select('seatNumber');
      const bookedSeats = remainingBookings.map(b => b.seatNumber);

      // Broadcast real-time Socket.IO event ONLY after successful MongoDB cancellation
      broadcastSeatCancelled({
        slotId,
        date: booking.date,
        seatNumber: booking.seatNumber,
        bookedSeats,
        bookingId: booking._id
      });

      sendCancellationEmail({
        to: booking.passengerEmail,
        passengerName: booking.passengerName,
        bookingCode: booking.bookingCode,
        seatNumber: booking.seatNumber,
        date: booking.date,
        slotTime: booking.slot?.time,
        routeName: booking.slot?.routeName,
        reason: 'Cancelled by passenger',
      }).catch(err => console.warn('[Mailer] Cancellation email error:', err.message));

      return res.json({ message: 'Booking cancelled successfully', booking });
    }

    const idx = memoryBookings.findIndex(b => b._id === bookingId);
    if (idx !== -1) {
      if (memoryBookings[idx].status === 'Cancelled') {
        return res.status(400).json({ message: 'This booking is already cancelled.' });
      }
      memoryBookings[idx].status = 'Cancelled';
      const slotId = memoryBookings[idx].slotId || memoryBookings[idx].slot?._id;
      const date = memoryBookings[idx].date;
      const seatNumber = memoryBookings[idx].seatNumber;

      const memBooked = memoryBookings
        .filter(b => (b.slotId === slotId || b.slot?._id === slotId) && b.date === date && b.status === 'Confirmed')
        .map(b => b.seatNumber);

      broadcastSeatCancelled({
        slotId,
        date,
        seatNumber,
        bookedSeats: memBooked,
        bookingId: memoryBookings[idx]._id
      });

      sendCancellationEmail({
        to: memoryBookings[idx].passengerEmail,
        passengerName: memoryBookings[idx].passengerName,
        bookingCode: memoryBookings[idx].bookingCode,
        seatNumber,
        date,
        slotTime: memoryBookings[idx].slot?.time,
        routeName: memoryBookings[idx].slot?.routeName,
        reason: 'Cancelled by passenger',
      }).catch(err => console.warn('[Mailer] Cancellation email error:', err.message));

      return res.json({ message: 'Booking cancelled successfully', booking: memoryBookings[idx] });
    }

    return res.status(404).json({ message: 'Booking not found' });
  } catch (err) {
    res.status(500).json({ message: 'Error cancelling booking', error: err.message });
  }
};

exports.deleteCancelledBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;

    if (isDbConnected() && mongoose.isValidObjectId(bookingId)) {
      const deleted = await Booking.findOneAndDelete({ _id: bookingId, status: 'Cancelled' });
      if (!deleted) {
        return res.status(404).json({ message: 'Cancelled booking not found' });
      }
      return res.json({ message: 'Cancelled pass deleted', bookingId });
    }

    const idx = memoryBookings.findIndex(b => b._id === bookingId && b.status === 'Cancelled');
    if (idx === -1) {
      return res.status(404).json({ message: 'Cancelled booking not found' });
    }
    memoryBookings.splice(idx, 1);
    return res.json({ message: 'Cancelled pass deleted', bookingId });
  } catch (err) {
    res.status(500).json({ message: 'Server error deleting cancelled booking', error: err.message });
  }
};

exports.getLiveTracking = async (req, res) => {
  try {
    const { busNumber } = req.params;
    const cleanBus = decodeURIComponent(busNumber || 'RJ 14 PA 2024');

    // Live driver info based on bus
    const drivers = {
      'RJ 14 PA 2024': { name: 'Rajesh Kumar Singh', phone: '+91 98290 41203', id: 'JKLU-DRV-08', exp: '9 Yrs' },
      'RJ 14 PB 1102': { name: 'Mukesh Choudhary', phone: '+91 94140 88219', id: 'JKLU-DRV-12', exp: '12 Yrs' },
      'RJ 14 PC 4410': { name: 'Vikram Shekhawat', phone: '+91 97850 55182', id: 'JKLU-DRV-03', exp: '7 Yrs' }
    };

    const driver = drivers[cleanBus] || {
      name: 'Rajesh Kumar Singh',
      phone: '+91 98290 41203',
      id: 'JKLU-DRV-08',
      exp: '9 Yrs'
    };

    // Realistic GPS snapshot
    const trackingData = {
      busNumber: cleanBus,
      busType: 'JKLU AC Executive Shuttle',
      driver,
      status: 'En Route',
      speedKmH: 42,
      currentLocation: 'Ajmer Expressway, approaching DCM Junction',
      currentStageIndex: 1, // 0: Origin, 1: Stop 1 to 2, 2: Stop 2 to 3, 3: Arrived
      progressPercent: 55,
      nextStop: 'Elements Mall',
      etaNextStopMinutes: 4,
      totalDistanceKm: 19.5,
      distanceCoveredKm: 10.8,
      lastGpsPing: new Date().toISOString(),
      trafficCondition: 'Moderate - On Schedule',
      stopsTimeline: [
        { name: 'JKLU Campus (Gate 1)', status: 'Departed', time: 'Departed Gate 1 on schedule' },
        { name: '200 feet bypass', status: 'Passed', time: 'Completed boarding/drop (~8 min ago)' },
        { name: 'Elements Mall', status: 'Next Stop', time: 'ETA in ~4 mins (Next Stop)' },
        { name: 'mansarovar metro station', status: 'Upcoming', time: 'ETA ~14 mins (Terminal Stop)' }
      ]
    };

    return res.json(trackingData);
  } catch (err) {
    res.status(500).json({ message: 'Error retrieving live tracking data', error: err.message });
  }
};
