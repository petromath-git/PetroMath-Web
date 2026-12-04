"use strict";
const config = require("../config/app-config");

module.exports = function(sequelize, DataTypes) {
    var Credit = sequelize.define(config.CREDIT_TABLE, {
        creditlist_id: {
            type: DataTypes.INTEGER,
            primaryKey: true,
            autoIncrement: true
        },
        location_code: DataTypes.STRING,
        Company_Name: DataTypes.STRING,
        card_flag: DataTypes.STRING,
        type: DataTypes.STRING,
        address: DataTypes.STRING,
        phoneno: DataTypes.STRING,
        gst: DataTypes.STRING,
        short_name: DataTypes.STRING,
        remittance_bank_id: DataTypes.INTEGER,
        // Set on a security-deposit ledger: the customer it holds the deposit of (#515)
        deposit_of_creditlist_id: DataTypes.INTEGER,
        Opening_Balance: DataTypes.DECIMAL,
        created_by: DataTypes.STRING,
        updated_by: DataTypes.STRING,
        creation_date: DataTypes.DATE,
        updation_date: DataTypes.DATE,
        effective_start_date: DataTypes.DATE,
        effective_end_date: DataTypes.DATE
    }, {
        timestamps: false,
        freezeTableName: true
    });

    return Credit;
};
