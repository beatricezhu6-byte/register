const { randomInt } = require('node:crypto');

/**
 * 身份池说明（2026-10-28 重写）
 * 原池子混了大量游戏/动画角色名（Kaltsit / Grit / Neryudova / Skamandros / Amiya …），
 * 生成结果是 "Kaltsit Grit"、"Yuxia Skamandros" 这种 Meta 一眼能看出机器编的组合。
 * 实测：三个不同出口 IP + 两套浏览器指纹，注册都被回 "You can't create a new account right now"，
 * 唯一没变的就是这名 + 生日（永远 1990-05-15）。所以换成常见美式/英式姓名，并按年龄随机生日。
 */

const firstNames = [
    'Emily', 'Sarah', 'Ashley', 'Jessica', 'Amanda', 'Megan', 'Rachel', 'Lauren', 'Hannah', 'Olivia',
    'Emma', 'Chloe', 'Grace', 'Madison', 'Abigail', 'Ella', 'Natalie', 'Katherine', 'Victoria', 'Julia',
    'Daniel', 'Michael', 'Christopher', 'Matthew', 'Joshua', 'Andrew', 'Ryan', 'Ethan', 'Jacob', 'Tyler',
    'Brandon', 'Justin', 'Nathan', 'Austin', 'Logan', 'Dylan', 'Caleb', 'Connor', 'Adam', 'Brian',
    'Jason', 'Kevin', 'Eric', 'Sean', 'Patrick', 'Thomas', 'Steven', 'Gregory', 'Paul', 'Peter',
    'Laura', 'Rebecca', 'Stephanie', 'Nicole', 'Heather', 'Amber', 'Danielle', 'Christina', 'Melissa', 'Vanessa',
    'Samantha', 'Katie', 'Holly', 'Bethany', 'Claire', 'Lucy', 'Alice', 'Sophie', 'Ella', 'Ruby',
    'George', 'Henry', 'Oliver', 'Jack', 'Charlie', 'Harry', 'Sam', 'Ben', 'Alex', 'Max',
    'Kyle', 'Aaron', 'Derek', 'Shawn', 'Craig', 'Douglas', 'Vincent', 'Marcus', 'Victor', 'Raymond'
];

const lastNames = [
    'Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Miller', 'Davis', 'Garcia', 'Rodriguez', 'Wilson',
    'Martinez', 'Anderson', 'Taylor', 'Thomas', 'Hernandez', 'Moore', 'Martin', 'Jackson', 'Thompson', 'White',
    'Lopez', 'Lee', 'Gonzalez', 'Harris', 'Clark', 'Lewis', 'Robinson', 'Walker', 'Perez', 'Hall',
    'Young', 'Allen', 'Sanchez', 'Wright', 'King', 'Scott', 'Green', 'Baker', 'Adams', 'Nelson',
    'Hill', 'Ramirez', 'Campbell', 'Mitchell', 'Roberts', 'Carter', 'Phillips', 'Evans', 'Turner', 'Torres',
    'Parker', 'Collins', 'Edwards', 'Stewart', 'Flores', 'Morris', 'Nguyen', 'Murphy', 'Rivera', 'Cook',
    'Rogers', 'Morgan', 'Peterson', 'Cooper', 'Reed', 'Bailey', 'Bell', 'Gomez', 'Kelly', 'Howard',
    'Ward', 'Cox', 'Diaz', 'Richardson', 'Wood', 'Watson', 'Brooks', 'Bennett', 'Gray', 'James',
    'Reyes', 'Cruz', 'Hughes', 'Price', 'Myers', 'Long', 'Foster', 'Sanders', 'Ross', 'Powell'
];

const monthNames = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
];

const passwordCharset = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$';

function pickRandom(list) {
    return list[randomInt(list.length)];
}

function generateRandomName() {
    return `${pickRandom(firstNames)} ${pickRandom(lastNames)}`;
}

/**
 * 随机生日：年龄 24–45（Meta 要求 13+，太年轻/太老的组合都更容易被风控）
 * 返回 { year, month, day, monthName }，monthName 用于匹配 en-US 的选项文案
 */
function generateBirthday() {
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const age = 24 + randomInt(22);          // 24..45
    const year = currentYear - age;
    const month = 1 + randomInt(12);         // 1..12
    const day = 1 + randomInt(28);           // 1..28，避开月份天数差异
    return { year, month, day, monthName: monthNames[month - 1] };
}

function generateRandomPassword(length = 16) {
    let password = '';

    for (let index = 0; index < length; index += 1) {
        password += passwordCharset[randomInt(passwordCharset.length)];
    }

    return `${password}A1!`;
}

module.exports = {
    generateRandomName,
    generateBirthday,
    generateRandomPassword,
};
