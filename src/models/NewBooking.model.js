import mongoose, { Schema } from "mongoose"

const tableSchema = new Schema({
    typeOfSample: {
        type: String
    },
    barcodeId: {
        type: String,
        required: true
    },
    testName: {
        type: String
    },
    ids: [
        {
            id: {
                type: mongoose.Types.ObjectId
            },
            collectionName: String
        },
    ]
})

// Report print / download audit trail.
// NOTE: This is an embedded (sub-document) audit log so that every booking
// keeps its own report access history. Older bookings will not have this
// field at all, so every consumer must treat it as optional.
const printAuditHistorySchema = new Schema({
    action: {
        type: String,
        enum: ['PRINT', 'DOWNLOAD'],
        default: 'DOWNLOAD'
    },
    user: { type: String },                              // Username / full name of the actor
    userId: { type: Schema.Types.ObjectId, ref: 'User' }, // User id of the actor
    role: { type: String },                              // Role of the actor (admin, staff, ...)
    reportId: { type: String },                          // Report document that was generated
    bookingId: { type: String },                         // Booking the report belongs to
    timestamp: { type: Date, default: Date.now }
}, { _id: true });

const printAuditSchema = new Schema({
    isPrinted: { type: Boolean, default: false },
    printedBy: { type: String, default: null },           // Username / User ID / Role
    printedById: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    printedByRole: { type: String, default: null },
    printedAt: { type: Date, default: null },
    lastAction: { type: String, default: null },          // PRINT | DOWNLOAD
    lastReportId: { type: String, default: null },
    printCount: { type: Number, default: 0 },
    history: [printAuditHistorySchema]
}, { _id: false });

const TestBookingSchema = new Schema({
    bookingId: {
        type: String,
        unique: true,
        required: true
    },
    date: {
        type: Date
    },
    time: {
        type: String
    },
    courierName: {
        type: String
    },
    courierId: {
        type: String
    },
    patientName: {
        type: String,
        required: true
    },
    year: {
        type: String
    },
    gender: {
        type: String,
        required: true
    },
    patientPhone: {
        type: String,
    },
    doctorName: {
        type: String
    },
    labName: {
        type: String
    },
    franchisee: {
        type: String
    },
    clinicalHistory: {
        type: String
    },
    file: {
        type: String
    },
    editHistory: [
        {
            fieldName: String,              // kaunsi field change hui
            oldValue: mongoose.Schema.Types.Mixed, // pehle kya tha
            newValue: mongoose.Schema.Types.Mixed, // ab kya hai
            editedById: { type: Schema.Types.ObjectId, ref: 'User' },
            editedByName: String,
            editedAt: { type: Date, default: Date.now }
        }
    ],
    tableData: [tableSchema],
    total: {
        type: Number,
        required: true
    },
    subFranchisee: {
        type: String
    },
    subFranchiseeId: {
        type: Schema.Types.ObjectId
    },
    savedDoctor: {
        type: String
    },
    savedDoctorId: {
        type: Schema.Types.ObjectId
    },
    savedLab: {
        type: String
    },
    savedLabId: {
        type: Schema.Types.ObjectId
    },
    status: {
        type: String,
        default: 'booked'
    },
    statusHistory: [{
        previousStatus: { type: String, required: true },
        newStatus: { type: String, required: true },
        reason: { type: String, required: true, trim: true },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        changedByRole: { type: String },
        changedAt: { type: Date, default: Date.now },
        requestId: { type: String },
    }],
    // Time a sample barcode of this booking was last accepted (Samples page, or
    // admin auto-accept). All Cases lists multi-layer tenants' bookings by it,
    // latest accepted first. Older bookings have no value; the list then falls
    // back to their status-history accept time, then to createdAt.
    lastAcceptedAt: { type: Date },
    cancelledAt: Date,
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    cancellationReason: { type: String, trim: true },
    // Report print / download audit trail (optional for legacy bookings).
    printAudit: {
        type: printAuditSchema,
        default: undefined
    },
    // Action tracking & Sign-off audit
    actionAudit: {
        type: Schema.Types.Mixed,
        default: undefined
    },
    signOffAudit: {
        type: Schema.Types.Mixed,
        default: undefined
    },
    isSignedOff: {
        type: Boolean,
        default: false
    },
    signedBy: {
        type: String,
        default: null
    },
    signedAt: {
        type: Date,
        default: null
    },
    isreportready: {
        type: Boolean,
        default: false
    },
    categorizedPDF: {
        type: Boolean,
        default: true
    },
    registeredOn: {
        type: String
    },
    collectedOn: {
        type: String
    },
    receivedOn: {
        type: String
    },
    reportedOn: {
        type: String
    },
    discountamount: {
        type: Number,
        default: 0
    },
    discountunit: {
        type: Number,
        default: 0
    },
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // Reference to the creator
    createdbyuser: { type: String, ref: 'User' }, // Reference to the creator
    commissions: [
        {
            userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            role: { type: String, enum: ['superFranchisee', 'franchisee', 'subFranchisee'] },
            amount: { type: Number },
            createdAt: { type: Date, default: Date.now },
        },
    ],
    createdAt: { type: Date, default: Date.now }
}, {
    timestamps: true
})

TestBookingSchema.index({ tenantId: 1, bookingId: 1 }, { unique: true });
TestBookingSchema.index({ tenantId: 1, createdBy: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, status: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, status: 1, date: -1 });
TestBookingSchema.index({ tenantId: 1, patientPhone: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, savedDoctorId: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, savedLabId: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, "tableData.barcodeId": 1 });
TestBookingSchema.index({ tenantId: 1, date: -1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, date: 1 });
TestBookingSchema.index({ tenantId: 1, patientName: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, doctorName: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, labName: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, createdbyuser: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, savedDoctor: 1, createdAt: -1 });
TestBookingSchema.index({ tenantId: 1, courierName: 1, createdAt: -1 });
TestBookingSchema.index({ createdAt: -1 });

// Text index for efficient full-text search across key string fields
TestBookingSchema.index({
    bookingId: 'text',
    patientName: 'text',
    patientPhone: 'text',
    doctorName: 'text',
    savedDoctor: 'text',
    labName: 'text',
    franchisee: 'text',
    subFranchisee: 'text',
    courierName: 'text',
    courierId: 'text',
    clinicalHistory: 'text',
    createdbyuser: 'text'
});

const newBooking = mongoose.model("testBooking", TestBookingSchema)

export { newBooking }
