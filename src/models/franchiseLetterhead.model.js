import mongoose, { Schema } from "mongoose";

// A letterhead the lab assigns to one franchisee (Print Settings > Franchise Letterheads).
// Every report of that franchisee's bookings is printed on it instead of the lab's own
// letterhead (Template collection): downloads, prints, merged PDFs and QR downloads.
// The lab's letterheads stay in Template; this collection never holds them.
const franchiseLetterheadSchema = new Schema(
    {
        tenantId: {
            type: Schema.Types.ObjectId,
            ref: "Tenant",
            required: true,
        },
        franchiseeId: {
            type: Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },
        url: {
            type: String,
            required: true,
            trim: true,
        },
        publicId: {
            type: String,
            default: "",
        },
        // Cloudinary resource type the image was uploaded as (needed to delete it).
        resourceType: {
            type: String,
            enum: ["image", "raw"],
            default: "image",
        },
        originalName: {
            type: String,
            default: "",
        },
        // Off: the letterhead is kept but reports go back to the lab's letterhead.
        isActive: {
            type: Boolean,
            default: true,
        },
        // Reports of the franchisee's sub-franchisees use this letterhead too, unless
        // they have an active letterhead of their own.
        applyToSubFranchisees: {
            type: Boolean,
            default: true,
        },
        // Off: the lab's header / footer / margins from Print Settings apply.
        // On: the values below are used whenever this letterhead is printed.
        useCustomLayout: {
            type: Boolean,
            default: false,
        },
        headermargin: { type: Number, default: null },
        footermargin: { type: Number, default: null },
        marginLeft: { type: Number, default: null },
        marginRight: { type: Number, default: null },
        headerContentGap: { type: Number, default: null },
        createdBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
        },
        updatedBy: {
            type: Schema.Types.ObjectId,
            ref: "User",
        },
    },
    { timestamps: true }
);

franchiseLetterheadSchema.index({ tenantId: 1, franchiseeId: 1 }, { unique: true });
franchiseLetterheadSchema.index({ tenantId: 1, isActive: 1 });

const FranchiseLetterhead = mongoose.model("FranchiseLetterhead", franchiseLetterheadSchema);

export { FranchiseLetterhead };
