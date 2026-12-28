require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const axios = require('axios');
const admin = require('firebase-admin');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
}

const db = admin.firestore();

// Route for Manager & Admin Portal
app.get('/manager', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'manager.html'));
});

// 1. Public Config (Serves keys from Render Environment Variables)
app.get('/api/config', (req, res) => {
  res.json({
    firebaseConfig: process.env.FIREBASE_CONFIG ? JSON.parse(process.env.FIREBASE_CONFIG) : null,
    paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || ''
  });
});

// 2. Get Verified Hostels (Strips private whatsapp numbers!)
app.get('/api/hostels', async (req, res) => {
  try {
    const snapshot = await db.collection('hostels')
      .where('status', '==', 'verified')
      .get();

    const hostels = snapshot.docs.map(doc => {
      const data = doc.data();
      delete data.whatsapp; // Keep private until GH₵ 20 payment!
      delete data.caretakerPhone;
      return { id: doc.id, ...data };
    });
    res.json({ hostels });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load hostels' });
  }
});

// 3. Manager Submit New Hostel (Quarantined as 'pending' + Private Contact Locked)
app.post('/api/listings/submit', async (req, res) => {
  try {
    const {
      name, institution, landmark, roomStructure, price,
      amenities, photos, managerName, managerRole, whatsapp
    } = req.body;

    const numericPrice = Number(price);
    if (!name || !institution || !whatsapp || numericPrice <= 0) {
      return res.status(400).json({ error: 'Please fill in hostel name, school, WhatsApp number, and valid price.' });
    }
    if (!Array.isArray(photos) || photos.length === 0) {
      return res.status(400).json({ error: 'Please upload at least 1 real photo.' });
    }

    const docRef = db.collection('hostels').doc();
    const hostelId = docRef.id;

    // Public record (Hidden until you click Approve)
    await docRef.set({
      name: name.trim().slice(0, 60),
      institution,
      landmark: (landmark || 'Near Campus').trim().slice(0, 80),
      roomStructure: roomStructure || '2-in-a-Room',
      price: numericPrice,
      amenities: Array.isArray(amenities) ? amenities : [],
      photos,
      status: 'pending',
      available: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    // Locked Private Caretaker Info
    await db.collection('hostels_private').doc(hostelId).set({
      managerName: (managerName || '').trim(),
      managerRole: managerRole || 'Caretaker',
      whatsapp: whatsapp.trim(),
      landmark: (landmark || '').trim(),
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({ success: true, hostelId });
  } catch (err) {
    res.status(500).json({ error: 'Submission failed. Please try again.' });
  }
});

// 4. Smart AI Matcher (Filters by exact campus first + clean JSON)
app.post('/api/ai-match', async (req, res) => {
  try {
    const { campus, maxBudget, roomPreference, priorities } = req.body;
    const budget = Number(maxBudget) || 10000;

    let query = db.collection('hostels').where('status', '==', 'verified');
    if (campus && campus !== 'All Schools') {
      query = query.where('institution', '==', campus);
    }

    const snapshot = await query.get();
    let candidates = snapshot.docs
      .map(doc => {
        const d = doc.data();
        delete d.whatsapp;
        return { id: doc.id, ...d };
      })
      .filter(h => Number(h.price) > 0 && Number(h.price) <= budget);

    if (roomPreference && roomPreference !== 'Any Room Type') {
      const filtered = candidates.filter(h =>
        (h.roomStructure || '').toLowerCase().includes(roomPreference.toLowerCase())
      );
      if (filtered.length > 0) candidates = filtered;
    }

    if (candidates.length === 0) {
      return res.json({
        summary: `No verified hostels found near ${campus} within GH₵ ${budget}/yr yet.`,
        matches: []
      });
    }

    if (process.env.OPENROUTER_API_KEY) {
      const prompt = `Rank the top 3 student hostels from this list for ${campus}, budget GH₵ ${budget}/yr, room "${roomPreference}", priorities "${priorities || 'quiet, water, near campus'}".
Return ONLY valid JSON without markdown:
{"summary":"1 short sentence","matches":[{"id":"exact_id","reason":"1 short reason"}]}
Hostels: ${JSON.stringify(candidates.map(c => ({
        id: c.id, name: c.name, price: c.price, room: c.roomStructure, amenities: c.amenities, landmark: c.landmark
      })))}`;

      const aiRes = await axios.post(
        'https://openrouter.ai',
        {
          model: 'google/gemini-2.0-flash-001',
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' }
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
            'Content-Type': 'application/json'
          }
        }
      );

      const parsed = JSON.parse(aiRes.data.choices[0].message.content);
      const matches = (parsed.matches || [])
        .map(m => {
          const full = candidates.find(c => c.id === m.id);
          return full ? { ...full, reason: m.reason } : null;
        })
        .filter(Boolean);

      return res.json({ summary: parsed.summary, matches });
    }

    candidates.sort((a, b) => Number(a.price) - Number(b.price));
    res.json({
      summary: `Top verified matches near ${campus} within GH₵ ${budget}/yr:`,
      matches: candidates.slice(0, 3).map(c => ({ ...c, reason: `${c.roomStructure || 'Verified'} • GH₵ ${c.price}/yr` }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Smart Matcher error. Try again.' });
  }
});

// 5. Verify Paystack GH₵ 20 Payment & Unlock Caretaker WhatsApp
app.post('/api/verify-payment', async (req, res) => {
  try {
    const { reference, hostelId, studentEmail } = req.body;
    if (!reference || !hostelId) {
      return res.status(400).json({ error: 'Missing payment reference.' });
    }

    const verifyRes = await axios.get(
      `https://paystack.co{encodeURIComponent(reference)}`,
      { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } }
    );

    const tx = verifyRes.data.data;
    if (tx.status !== 'success' || tx.amount < 2000) {
      return res.status(402).json({ error: 'Payment not confirmed.' });
    }

    // Check private collection first, fallback to legacy whatsapp field on main doc
    const privSnap = await db.collection('hostels_private').doc(hostelId).get();
    const pubSnap = await db.collection('hostels').doc(hostelId).get();
    const pubData = pubSnap.exists ? pubSnap.data() : {};
    const privData = privSnap.exists ? privSnap.data() : {};

    const phone = privData.whatsapp || pubData.whatsapp;
    if (!phone) {
      return res.status(404).json({ error: 'Caretaker contact not found.' });
    }

    await db.collection('bookings').doc(reference).set({
      reference,
      hostelId,
      hostelName: pubData.name || '',
      studentEmail: studentEmail || tx.customer?.email || '',
      amountGHS: tx.amount / 100,
      verifiedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.json({
      success: true,
      receiptId: reference,
      hostelName: pubData.name || 'Verified Hostel',
      managerName: privData.managerName || 'Verified Caretaker',
      whatsapp: phone,
      landmark: privData.landmark || pubData.landmark || 'Near Campus'
    });
  } catch (err) {
    res.status(500).json({ error: 'Could not verify payment.' });
  }
});

// 6. Admin Endpoints (Protected by ADMIN_MASTER_KEY)
function checkAdmin(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!process.env.ADMIN_MASTER_KEY || key !== process.env.ADMIN_MASTER_KEY) {
    return res.status(401).json({ error: 'Invalid Admin Key' });
  }
  next();
}

app.get('/api/admin/listings', checkAdmin, async (req, res) => {
  try {
    const pubSnap = await db.collection('hostels').get();
    const privSnap = await db.collection('hostels_private').get();
    const privMap = {};
    privSnap.docs.forEach(d => { privMap[d.id] = d.data(); });

    const listings = pubSnap.docs.map(d => {
      const data = d.data();
      const priv = privMap[d.id] || {};
      return {
        id: d.id,
        ...data,
        managerName: priv.managerName || 'Legacy Listing',
        managerRole: priv.managerRole || 'Caretaker',
        whatsapp: priv.whatsapp || data.whatsapp || 'No number'
      };
    });
    res.json({ listings });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load admin listings' });
  }
});

app.post('/api/admin/approve', checkAdmin, async (req, res) => {
  try {
    const { hostelId, status } = req.body;
    await db.collection('hostels').doc(hostelId).update({ status });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Update failed' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`DukesHostelHub running on port ${PORT}`));

